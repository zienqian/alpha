package auth

import (
	"crypto/rand"
	"encoding/base64"
	"fmt"
	"math/big"
	"strings"
)

const DeviceTokenPrefix = "dt_"

// userCodeAlphabet omits visually ambiguous characters (0, O, 1, I, L).
const userCodeAlphabet = "23456789ABCDEFGHJKMNPQRSTUVWXYZ"

// GenerateDeviceToken returns a revocable plaintext device token (shown once) and its SHA-256 hash.
func GenerateDeviceToken() (raw string, hash string, err error) {
	buf := make([]byte, 32)
	if _, err = rand.Read(buf); err != nil {
		return "", "", fmt.Errorf("generate device token entropy: %w", err)
	}
	raw = DeviceTokenPrefix + base64.RawURLEncoding.EncodeToString(buf)
	return raw, HashSecret(raw), nil
}

// GenerateDeviceCode returns a high-entropy polling secret and its SHA-256 hash for RFC-8628-style pairing.
func GenerateDeviceCode() (raw string, hash string, err error) {
	buf := make([]byte, 32)
	if _, err = rand.Read(buf); err != nil {
		return "", "", fmt.Errorf("generate device code entropy: %w", err)
	}
	raw = base64.RawURLEncoding.EncodeToString(buf)
	return raw, HashSecret(raw), nil
}

// GenerateUserCode generates an 8-character human-readable pairing code formatted as XXXX-XXXX.
func GenerateUserCode() (string, error) {
	max := big.NewInt(int64(len(userCodeAlphabet)))
	chars := make([]byte, 8)
	for i := range chars {
		n, err := rand.Int(rand.Reader, max)
		if err != nil {
			return "", fmt.Errorf("generate user code: %w", err)
		}
		chars[i] = userCodeAlphabet[n.Int64()]
	}
	return string(chars[:4]) + "-" + string(chars[4:]), nil
}

// NormalizeUserCode trims whitespace, uppercases, and canonicalizes XXXX-XXXX formatting.
func NormalizeUserCode(input string) string {
	s := strings.ToUpper(strings.TrimSpace(input))
	s = strings.ReplaceAll(s, " ", "")
	s = strings.ReplaceAll(s, "-", "")
	if len(s) == 8 {
		return s[:4] + "-" + s[4:]
	}
	return s
}
