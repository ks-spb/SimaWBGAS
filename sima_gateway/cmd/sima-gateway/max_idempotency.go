package main

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"sync"
	"time"
)

const (
	maxDeliveryPending   = "pending"
	maxDeliveryCompleted = "completed"
)

// maxDeliveryRecord stores only delivery state and safe correlation metadata.
// MAX tokens, request bodies and bot credentials are deliberately excluded.
type maxDeliveryRecord struct {
	State         string `json:"state"`
	FileSHA256    string `json:"file_sha256"`
	CreatedAt     string `json:"created_at"`
	CompletedAt   string `json:"completed_at,omitempty"`
	MessageID     string `json:"message_id,omitempty"`
	UploadStatus  int    `json:"upload_status,omitempty"`
	MessageStatus int    `json:"message_status,omitempty"`
}

type maxIdempotencyDecision string

const (
	maxIdempotencyStart     maxIdempotencyDecision = "start"
	maxIdempotencyCompleted maxIdempotencyDecision = "completed"
	maxIdempotencyUncertain maxIdempotencyDecision = "uncertain"
	maxIdempotencyConflict  maxIdempotencyDecision = "conflict"
)

// maxIdempotencyStore persists delivery state across service restarts.
type maxIdempotencyStore struct {
	directory string
	mu        sync.Mutex
}

func newMaxIdempotencyStore(directory string) *maxIdempotencyStore {
	return &maxIdempotencyStore{directory: directory}
}

func (s *maxIdempotencyStore) begin(key, fileSHA256 string) (maxIdempotencyDecision, maxDeliveryRecord, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	existing, found, err := s.read(key)
	if err != nil || found {
		return s.decideExisting(existing, found, fileSHA256, err)
	}
	record := maxDeliveryRecord{State: maxDeliveryPending, FileSHA256: fileSHA256, CreatedAt: time.Now().UTC().Format(time.RFC3339Nano)}
	if err := s.writeNew(key, record); err != nil {
		return s.retryAfterConcurrentWrite(key, fileSHA256, err)
	}
	return maxIdempotencyStart, record, nil
}

func (s *maxIdempotencyStore) decideExisting(record maxDeliveryRecord, found bool, fileSHA256 string, err error) (maxIdempotencyDecision, maxDeliveryRecord, error) {
	if err != nil {
		return "", maxDeliveryRecord{}, err
	}
	if !found {
		return maxIdempotencyStart, maxDeliveryRecord{}, nil
	}
	if record.FileSHA256 != fileSHA256 {
		return maxIdempotencyConflict, record, nil
	}
	if record.State == maxDeliveryCompleted {
		return maxIdempotencyCompleted, record, nil
	}
	return maxIdempotencyUncertain, record, nil
}

func (s *maxIdempotencyStore) retryAfterConcurrentWrite(key, fileSHA256 string, writeErr error) (maxIdempotencyDecision, maxDeliveryRecord, error) {
	if !errors.Is(writeErr, os.ErrExist) {
		return "", maxDeliveryRecord{}, writeErr
	}
	record, found, readErr := s.read(key)
	return s.decideExisting(record, found, fileSHA256, readErr)
}

func (s *maxIdempotencyStore) complete(key string, record maxDeliveryRecord) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	record.State = maxDeliveryCompleted
	record.CompletedAt = time.Now().UTC().Format(time.RFC3339Nano)
	return s.writeReplace(key, record)
}

func (s *maxIdempotencyStore) clearPending(key, fileSHA256 string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	record, found, err := s.read(key)
	if err != nil || !found || record.State != maxDeliveryPending || record.FileSHA256 != fileSHA256 {
		return err
	}
	return os.Remove(s.filePath(key))
}

func (s *maxIdempotencyStore) read(key string) (maxDeliveryRecord, bool, error) {
	data, err := os.ReadFile(s.filePath(key))
	if errors.Is(err, os.ErrNotExist) {
		return maxDeliveryRecord{}, false, nil
	}
	if err != nil {
		return maxDeliveryRecord{}, false, err
	}
	var record maxDeliveryRecord
	if err := json.Unmarshal(data, &record); err != nil {
		return maxDeliveryRecord{}, false, err
	}
	return record, true, nil
}

func (s *maxIdempotencyStore) writeNew(key string, record maxDeliveryRecord) error {
	if err := os.MkdirAll(s.directory, 0700); err != nil {
		return err
	}
	data, err := json.Marshal(record)
	if err != nil {
		return err
	}
	file, err := os.OpenFile(s.filePath(key), os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return err
	}
	defer file.Close()
	_, err = file.Write(data)
	return err
}

func (s *maxIdempotencyStore) writeReplace(key string, record maxDeliveryRecord) error {
	if err := os.MkdirAll(s.directory, 0700); err != nil {
		return err
	}
	data, err := json.Marshal(record)
	if err != nil {
		return err
	}
	return os.WriteFile(s.filePath(key), data, 0600)
}

func (s *maxIdempotencyStore) filePath(key string) string {
	sum := sha256.Sum256([]byte(key))
	return filepath.Join(s.directory, hex.EncodeToString(sum[:])+".json")
}
