package core

import (
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"time"
)

// A project folder may come from someone else, so the files the app reads
// and rewrites in it are untrusted: a planted symlink must not redirect a
// write outside it, and a huge file or a FIFO must not hang the app.

// maxProjectFile is the largest status, progress, result or card file read.
const maxProjectFile = 16 << 20

// writeFileAtomic writes path through a new temporary file beside it
// (created exclusively, so never through an existing file or symlink),
// then renames it over path (which replaces a symlink, not its target).
func writeFileAtomic(path string, data []byte) error {
	pending, err := os.CreateTemp(filepath.Dir(path), "."+filepath.Base(path)+".*.tmp")
	if err != nil {
		return err
	}
	name := pending.Name()
	_, err = pending.Write(data)
	if err == nil {
		err = pending.Chmod(0o644)
	}
	if closeErr := pending.Close(); err == nil {
		err = closeErr
	}
	if err == nil {
		err = os.Rename(name, path)
		// Windows refuses to replace path while another handle has it open
		// without delete sharing, as every read by Go does ("Access is
		// denied"). Readers close these small files within milliseconds, so
		// try again for up to a second.
		for wait := time.Millisecond; runtime.GOOS == "windows" && errors.Is(err, os.ErrPermission) && wait < time.Second; wait *= 2 {
			time.Sleep(wait)
			err = os.Rename(name, path)
		}
	}
	if err != nil {
		_ = os.Remove(name)
	}
	return err
}

// WriteFileAtomic is writeFileAtomic for the shell's own settings files
// (a crash mid-write leaves the old file, never a truncated one).
func WriteFileAtomic(path string, data []byte) error { return writeFileAtomic(path, data) }

// isRegularFile: path itself (not a symlink's target) is a regular file.
func isRegularFile(path string) bool {
	info, err := os.Lstat(path)
	return err == nil && info.Mode().IsRegular()
}

// readProjectFile reads a regular file (not a symlink, FIFO or device) of
// at most maxProjectFile bytes.
func readProjectFile(path string) ([]byte, error) {
	if info, err := os.Lstat(path); err != nil {
		return nil, err
	} else if !info.Mode().IsRegular() {
		return nil, fmt.Errorf("%s is not a regular file", filepath.Base(path))
	}
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	data, err := io.ReadAll(io.LimitReader(f, maxProjectFile+1))
	if err != nil {
		return nil, err
	}
	if len(data) > maxProjectFile {
		return nil, fmt.Errorf("%s is larger than %d MB", filepath.Base(path), maxProjectFile>>20)
	}
	return data, nil
}

// readProjectTail reads the last max bytes at most of a regular file (not a
// symlink, FIFO or device), for logs that may be long.
func readProjectTail(path string, max int64) ([]byte, error) {
	info, err := os.Lstat(path)
	if err != nil {
		return nil, err
	} else if !info.Mode().IsRegular() {
		return nil, fmt.Errorf("%s is not a regular file", filepath.Base(path))
	}
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	if size := info.Size(); size > max {
		if _, err := f.Seek(size-max, io.SeekStart); err != nil {
			return nil, err
		}
	}
	return io.ReadAll(io.LimitReader(f, max))
}
