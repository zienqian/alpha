package hands

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"

	"cloud-agent-server/pkg/handsproto"
)

var blockedSegments = map[string]struct{}{
	".ssh":   {},
	".aws":   {},
	".gnupg": {},
}

func sha256Hex(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

func canonicalRoot(root string) (string, error) {
	abs, err := filepath.Abs(root)
	if err != nil {
		return "", &handsproto.RPCError{Code: handsproto.ErrCodeWorkspaceNotFound, Message: "invalid workspace root"}
	}
	resolved, err := filepath.EvalSymlinks(abs)
	if err != nil {
		return "", &handsproto.RPCError{Code: handsproto.ErrCodeWorkspaceNotFound, Message: "workspace root not accessible"}
	}
	info, err := os.Lstat(resolved)
	if err != nil || !info.IsDir() {
		return "", &handsproto.RPCError{Code: handsproto.ErrCodeWorkspaceNotFound, Message: "workspace root is not a directory"}
	}
	return resolved, nil
}

func isInside(root, target string) bool {
	if runtime.GOOS == "windows" {
		root = strings.ToLower(root)
		target = strings.ToLower(target)
	}
	rel, err := filepath.Rel(root, target)
	if err != nil {
		return false
	}
	if rel == "." {
		return true
	}
	return rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator)) && !filepath.IsAbs(rel)
}

// ResolvePath validates and resolves a workspace-relative path, rejecting traversal, symlinks, and blocked directories.
func ResolvePath(root, relPath string, allowMissingLeaf, mustBeDir bool) (string, error) {
	canonRoot, err := canonicalRoot(root)
	if err != nil {
		return "", err
	}

	if strings.ContainsRune(relPath, '\x00') {
		return "", &handsproto.RPCError{Code: handsproto.ErrCodeInvalidArgument, Message: "path contains NUL byte"}
	}

	trimmed := strings.TrimSpace(relPath)
	if trimmed == "" || trimmed == "." {
		return canonRoot, nil
	}

	// Reject absolute paths and Windows drive/UNC prefixes.
	if filepath.IsAbs(trimmed) || strings.HasPrefix(trimmed, "/") || strings.HasPrefix(trimmed, `\`) || filepath.VolumeName(trimmed) != "" {
		return "", &handsproto.RPCError{Code: handsproto.ErrCodePathEscape, Message: "absolute paths are not allowed"}
	}

	// Split normalized forward/backward slashes cleanly.
	normalized := strings.ReplaceAll(trimmed, `\`, "/")
	rawParts := strings.Split(normalized, "/")
	segments := make([]string, 0, len(rawParts))
	for _, seg := range rawParts {
		if seg == "" || seg == "." {
			continue
		}
		if seg == ".." {
			return "", &handsproto.RPCError{Code: handsproto.ErrCodePathEscape, Message: "path traversal is not allowed"}
		}
		if _, blocked := blockedSegments[strings.ToLower(seg)]; blocked {
			return "", &handsproto.RPCError{Code: handsproto.ErrCodePathEscape, Message: "access to sensitive directory is blocked"}
		}
		segments = append(segments, seg)
	}

	if len(segments) == 0 {
		return canonRoot, nil
	}

	current := canonRoot
	for i, seg := range segments {
		isLast := i == len(segments)-1
		next := filepath.Join(current, seg)
		info, err := os.Lstat(next)
		if err != nil {
			if errors.Is(err, os.ErrNotExist) && allowMissingLeaf {
				// For missing parent directories during fs.write, ensure every remaining segment stays inside canonRoot.
				candidate := filepath.Join(append([]string{current}, segments[i:]...)...)
				if !isInside(canonRoot, candidate) {
					return "", &handsproto.RPCError{Code: handsproto.ErrCodePathEscape, Message: "target path escapes workspace"}
				}
				return candidate, nil
			}
			if errors.Is(err, os.ErrNotExist) {
				return "", &handsproto.RPCError{Code: handsproto.ErrCodeFileNotFound, Message: "path not found"}
			}
			return "", &handsproto.RPCError{Code: handsproto.ErrCodeInternal, Message: err.Error()}
		}

		if info.Mode()&os.ModeSymlink != 0 {
			return "", &handsproto.RPCError{Code: handsproto.ErrCodeSymlinkForbidden, Message: "symbolic links are not allowed"}
		}

		resolved, err := filepath.EvalSymlinks(next)
		if err != nil {
			return "", &handsproto.RPCError{Code: handsproto.ErrCodeInternal, Message: err.Error()}
		}
		if !isInside(canonRoot, resolved) {
			return "", &handsproto.RPCError{Code: handsproto.ErrCodePathEscape, Message: "resolved path escapes workspace"}
		}

		if (!isLast || mustBeDir) && !info.IsDir() {
			return "", &handsproto.RPCError{Code: handsproto.ErrCodeInvalidArgument, Message: "expected directory"}
		}
		current = resolved
	}

	return current, nil
}
