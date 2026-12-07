package auth_test

import (
	"testing"
	"time"

	"cloud-agent-server/internal/auth"
)

func TestPasswordHashAndVerify(t *testing.T) {
	if _, err := auth.HashPassword("short"); err == nil {
		t.Fatal("expected error for password shorter than 8 chars")
	}

	hash, err := auth.HashPassword("super-secret-pass")
	if err != nil {
		t.Fatalf("HashPassword failed: %v", err)
	}
	if !auth.VerifyPassword("super-secret-pass", hash) {
		t.Fatal("expected password to verify")
	}
	if auth.VerifyPassword("wrong-password", hash) {
		t.Fatal("expected wrong password to fail verification")
	}
}

func TestAPIKeyGeneration(t *testing.T) {
	raw, prefix, hash, err := auth.GenerateAPIKey()
	if err != nil {
		t.Fatalf("GenerateAPIKey failed: %v", err)
	}
	if !auth.IsAPIKey(raw) {
		t.Fatalf("expected raw key %q to have API key prefix", raw)
	}
	if len(prefix) != 11 {
		t.Fatalf("expected prefix length 11, got %d", len(prefix))
	}
	if hash != auth.HashSecret(raw) {
		t.Fatal("returned hash does not match HashSecret(raw)")
	}
}

func TestJWTSignAndVerify(t *testing.T) {
	mgr := auth.NewJWTManager("test-secret-0123456789abcdef0123456789", "test-issuer", time.Hour)

	tok, exp, err := mgr.Sign("user-42", "alice@example.com")
	if err != nil {
		t.Fatalf("Sign failed: %v", err)
	}
	if exp.Before(time.Now().UTC()) {
		t.Fatal("expected future expiration")
	}

	claims, err := mgr.Verify(tok)
	if err != nil {
		t.Fatalf("Verify failed: %v", err)
	}
	if claims.Subject != "user-42" || claims.Email != "alice@example.com" {
		t.Fatalf("unexpected claims: %+v", claims)
	}

	other := auth.NewJWTManager("wrong-secret-0123456789abcdef0123456789", "test-issuer", time.Hour)
	if _, err := other.Verify(tok); err == nil {
		t.Fatal("expected verification failure with wrong secret")
	}
}
