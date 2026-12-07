package database_test

import (
	"context"
	"testing"

	"cloud-agent-server/internal/database"
	"cloud-agent-server/internal/testdb"
	"cloud-agent-server/migrations"
)

func TestPostgresMigrateCreatesControlPlaneTables(t *testing.T) {
	db := testdb.OpenIsolatedPostgres(t)

	// Running Migrate a second time must be idempotent.
	if err := database.Migrate(context.Background(), db); err != nil {
		t.Fatalf("idempotent migrate postgres: %v", err)
	}

	expectedTables := []string{
		"users",
		"api_keys",
		"nodes",
		"node_pairings",
		"workspaces",
		"agents",
		"sessions",
		"runs",
		"messages",
		"tool_approvals",
		"run_events",
	}
	for _, tbl := range expectedTables {
		if !db.Migrator().HasTable(tbl) {
			t.Fatalf("expected migrated table %q to exist", tbl)
		}
	}
}

func TestPostgresMigrationFilesEmbedded(t *testing.T) {
	fsys, err := migrations.FS()
	if err != nil {
		t.Fatalf("load postgres embedded migrations: %v", err)
	}
	f, err := fsys.Open("00001_init_control_plane.sql")
	if err != nil {
		t.Fatalf("expected 00001_init_control_plane.sql in postgres migrations: %v", err)
	}
	_ = f.Close()
}
