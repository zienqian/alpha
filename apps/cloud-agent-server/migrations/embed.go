package migrations

import (
	"embed"
	"io/fs"
)

//go:embed postgres/*.sql
var files embed.FS

// FS returns the embedded PostgreSQL SQL migration filesystem.
func FS() (fs.FS, error) {
	return fs.Sub(files, "postgres")
}
