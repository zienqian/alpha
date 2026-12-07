package testdb

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"fmt"
	"net/url"
	"os"
	"strings"
	"testing"

	"gorm.io/gorm"

	"cloud-agent-server/internal/config"
	"cloud-agent-server/internal/database"
)

// OpenIsolatedPostgres connects to the PostgreSQL server specified by TEST_DATABASE_DSN,
// creates a dedicated temporary schema for the test, applies all embedded goose migrations,
// and drops the schema automatically during t.Cleanup so shared servers stay spotless.
//
// If TEST_DATABASE_DSN is not set, the calling test is skipped cleanly.
func OpenIsolatedPostgres(t *testing.T) *gorm.DB {
	t.Helper()

	baseDSN := strings.TrimSpace(os.Getenv("TEST_DATABASE_DSN"))
	if baseDSN == "" {
		t.Skip("TEST_DATABASE_DSN not set; skipping PostgreSQL integration test")
	}

	adminDB, err := database.New(config.DatabaseConfig{
		DSN:          baseDSN,
		MaxIdleConns: 1,
		MaxOpenConns: 2,
	}, true)
	if err != nil {
		t.Fatalf("connect test postgres: %v", err)
	}

	var randBuf [6]byte
	if _, err := rand.Read(randBuf[:]); err != nil {
		_ = database.Close(adminDB)
		t.Fatalf("generate test schema name: %v", err)
	}
	schema := "test_" + hex.EncodeToString(randBuf[:])

	if err := adminDB.Exec(fmt.Sprintf("CREATE SCHEMA %s", schema)).Error; err != nil {
		_ = database.Close(adminDB)
		t.Fatalf("create test schema %s: %v", schema, err)
	}

	scopedDSN, err := withSearchPath(baseDSN, schema)
	if err != nil {
		_ = adminDB.Exec(fmt.Sprintf("DROP SCHEMA IF EXISTS %s CASCADE", schema))
		_ = database.Close(adminDB)
		t.Fatalf("build scoped postgres dsn: %v", err)
	}

	db, err := database.New(config.DatabaseConfig{
		DSN:          scopedDSN,
		MaxIdleConns: 2,
		MaxOpenConns: 10,
	}, true)
	if err != nil {
		_ = adminDB.Exec(fmt.Sprintf("DROP SCHEMA IF EXISTS %s CASCADE", schema))
		_ = database.Close(adminDB)
		t.Fatalf("open scoped postgres db: %v", err)
	}

	t.Cleanup(func() {
		_ = database.Close(db)
		_ = adminDB.Exec(fmt.Sprintf("DROP SCHEMA IF EXISTS %s CASCADE", schema))
		_ = database.Close(adminDB)
	})

	if err := database.Migrate(context.Background(), db); err != nil {
		t.Fatalf("migrate test postgres schema %s: %v", schema, err)
	}

	return db
}

func withSearchPath(dsn, schema string) (string, error) {
	trimmed := strings.TrimSpace(dsn)
	if strings.HasPrefix(trimmed, "postgres://") || strings.HasPrefix(trimmed, "postgresql://") {
		u, err := url.Parse(trimmed)
		if err != nil {
			return "", err
		}
		q := u.Query()
		q.Set("search_path", schema)
		u.RawQuery = q.Encode()
		return u.String(), nil
	}
	return trimmed + " search_path=" + schema, nil
}
