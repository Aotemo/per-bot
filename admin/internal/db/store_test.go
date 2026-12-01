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
	if _, err := store.DeleteDocument(docID); err != nil {
		t.Fatal(err)
	}
}

func TestEscalationsBatchProposalsAndConversationDelete(t *testing.T) {
	store, err := Open(filepath.Join(t.TempDir(), "test2.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = store.Close() }()

	// Seed two pending proposals and batch approve them.
	_, err = store.sqlDB.Exec(`
		INSERT INTO memory_proposals (user_open_id, content, source, status, created_at, expires_at)
		VALUES ('ou_u1', 'Uses Neovim', 'model', 'pending', 1000, 999999),
		       ('ou_u1', 'Prefers dark mode', 'model', 'pending', 1000, 999999)
	`)
	if err != nil {
		t.Fatal(err)
	}
	resolved, _, err := store.BatchResolveProposals([]int64{1, 2}, "approve", 2000)
	if err != nil || resolved != 2 {
		t.Fatalf("expected 2 resolved proposals, got %d (err=%v)", resolved, err)
	}

	// Seed an escalation and test resolve/reopen/delete lifecycle.
	_, err = store.sqlDB.Exec(`
		INSERT INTO escalations (topic_id, chat_id, chat_type, asker_open_id, asker_name, question, reason, status, created_at)
		VALUES ('t_1', 'oc_1', 'group', 'ou_u1', 'Alice', 'What is the SLA?', 'Not in KB', 'open', 3000)
	`)
	if err != nil {
		t.Fatal(err)
	}
	counts, err := store.GetCounts(4000)
	if err != nil || counts.OpenEscalations != 1 {
		t.Fatalf("expected 1 open escalation, got %+v (err=%v)", counts, err)
	}
	if err := store.ResolveEscalation(1, "Added SLA doc", 5000); err != nil {
		t.Fatal(err)
	}
	items, err := store.ListEscalations("resolved", "SLA")
	if err != nil || len(items) != 1 || items[0].ResolutionNote == nil || *items[0].ResolutionNote != "Added SLA doc" {
		t.Fatalf("unexpected resolved escalations: %+v (err=%v)", items, err)
	}
	if err := store.ReopenEscalation(1); err != nil {
		t.Fatal(err)
	}
	if err := store.DeleteEscalation(1); err != nil {
		t.Fatal(err)
	}

	// Seed conversations + messages to verify batched speaker loading and delete.
	_, err = store.sqlDB.Exec(`
		INSERT INTO conversations (topic_id, chat_id, chat_type, created_at, last_message_at)
		VALUES ('topic_a', 'oc_1', 'group', 1000, 2000), ('topic_b', 'oc_2', 'private', 1000, 3000);
		INSERT INTO conversation_messages (topic_id, role, sender_open_id, sender_name, content, created_at)
		VALUES ('topic_a', 'user', 'ou_u1', 'Alice', 'Hello A', 2000),
		       ('topic_b', 'user', 'ou_u2', 'Bob', 'Hello B', 3000);
	`)
	if err != nil {
		t.Fatal(err)
	}
	convs, err := store.ListConversations("", "all")
	if err != nil || len(convs) != 2 {
		t.Fatalf("expected 2 conversations, got %d (err=%v)", len(convs), err)
	}
	if len(convs[0].Speakers) != 1 || convs[0].Speakers[0].OpenID != "ou_u2" {
		t.Fatalf("unexpected speakers for topic_b: %+v", convs[0].Speakers)
	}
	if err := store.DeleteConversation("topic_a"); err != nil {
		t.Fatal(err)
	}
	convs, err = store.ListConversations("", "all")
	if err != nil || len(convs) != 1 {
		t.Fatalf("expected 1 conversation after delete, got %d", len(convs))
	}

	// Title, summary, single-message edit/delete, and batch delete.
	if err := store.UpdateConversationTitle("topic_b", "项目复盘讨论"); err != nil {
		t.Fatal(err)
	}
	if err := store.UpdateConversationSummary("topic_b", "手动摘要内容"); err != nil {
		t.Fatal(err)
	}
	detail, err := store.GetConversation("topic_b")
	if err != nil || detail.Title == nil || *detail.Title != "项目复盘讨论" || detail.Summary == nil || *detail.Summary != "手动摘要内容" {
		t.Fatalf("unexpected detail after title/summary update: %+v (err=%v)", detail, err)
	}
	if len(detail.Messages) != 1 {
		t.Fatalf("expected 1 message in topic_b, got %d", len(detail.Messages))
	}
	msgID := detail.Messages[0].ID
	updatedMsg, err := store.UpdateConversationMessage("topic_b", msgID, "修正后的内容")
	if err != nil || updatedMsg.Content != "修正后的内容" {
		t.Fatalf("unexpected updated message: %+v (err=%v)", updatedMsg, err)
	}
	if err := store.DeleteConversationMessage("topic_b", msgID); err != nil {
		t.Fatal(err)
	}
	if err := store.UpdateConversationSummary("topic_b", ""); err != nil {
		t.Fatal(err)
	}
	detail, err = store.GetConversation("topic_b")
	if err != nil || len(detail.Messages) != 0 || detail.Summary != nil {
		t.Fatalf("expected empty messages and nil summary, got %+v (err=%v)", detail, err)
	}
	deletedCount, err := store.BatchDeleteConversations([]string{"topic_b", "nonexistent"})
	if err != nil || deletedCount != 1 {
		t.Fatalf("expected 1 batch deleted conversation, got %d (err=%v)", deletedCount, err)
	}
}
