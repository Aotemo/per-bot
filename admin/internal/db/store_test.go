package db

import (
	"path/filepath"
	"testing"
)

func TestMemoriesProposalsDocumentsAndConversations(t *testing.T) {
	store, err := Open(filepath.Join(t.TempDir(), "test.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = store.Close() }()

	mem, err := store.CreateMemory("ou_owner", "ou_owner", "Prefers Go and TypeScript", 1000)
	if err != nil {
		t.Fatal(err)
	}
	if !mem.IsOwner {
		t.Fatal("expected IsOwner=true")
	}

	if _, err := store.UpdateMemory("ou_owner", mem.ID, "Prefers Go, TypeScript, and SQLite", 2000); err != nil {
		t.Fatal(err)
	}
	memories, users, err := store.ListMemories("ou_owner", "", "SQLite")
	if err != nil {
		t.Fatal(err)
	}
	if len(memories) != 1 || len(users) != 1 {
		t.Fatalf("expected 1 memory and 1 user, got %d / %d", len(memories), len(users))
	}

	docID, err := store.UploadOwnerDocument("ou_owner", "notes.md", "# Notes\nHello", 3000)
	if err != nil {
		t.Fatal(err)
	}
	detail, err := store.GetDocument(docID)
	if err != nil {
		t.Fatal(err)
	}
	if detail.Name != "notes.md" || detail.Status != "pending" {
		t.Fatalf("unexpected document detail: %+v", detail)
	}

	queued, err := store.RequeueIndexJobs("all", 4000)
	if err != nil || queued != 1 {
		t.Fatalf("expected 1 requeued job, got %d (err=%v)", queued, err)
	}
	if err := store.DeleteDocument(docID); err != nil {
		t.Fatal(err)
	}
}
