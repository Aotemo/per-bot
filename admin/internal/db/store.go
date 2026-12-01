package db

import (
	"database/sql"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"

	_ "modernc.org/sqlite"
)

var (
	ErrNotFound = errors.New("record not found")
	ErrConflict = errors.New("invalid state transition")
)

type Store struct {
	sqlDB *sql.DB
}

type Counts struct {
	PendingProposals int
	PendingIndexJobs int
	FailedIndexJobs  int
	OpenEscalations  int
}

type DocumentCardInfo struct {
	CardID         string
	Name           string
	UploaderOpenID string
}

type EscalationItem struct {
	ID             int64   `json:"id"`
	TopicID        string  `json:"topicId"`
	ChatID         string  `json:"chatId"`
	ChatType       string  `json:"chatType"`
	MessageID      *string `json:"messageId"`
	AskerOpenID    string  `json:"askerOpenId"`
	AskerName      *string `json:"askerName"`
	Question       string  `json:"question"`
	Reason         string  `json:"reason"`
	Status         string  `json:"status"`
	ResolutionNote *string `json:"resolutionNote"`
	CreatedAt      int64   `json:"createdAt"`
	ResolvedAt     *int64  `json:"resolvedAt"`
}

type KnownUser struct {
	OpenID      string  `json:"openId"`
	Name        *string `json:"name"`
	IsOwner     bool    `json:"isOwner"`
	MemoryCount int     `json:"memoryCount"`
}

type MemoryItem struct {
	ID         int64   `json:"id"`
	UserOpenID string  `json:"userOpenId"`
	UserName   *string `json:"userName"`
	IsOwner    bool    `json:"isOwner"`
	Content    string  `json:"content"`
	CreatedAt  int64   `json:"createdAt"`
	UpdatedAt  int64   `json:"updatedAt"`
}

type ProposalItem struct {
	ID                  int64   `json:"id"`
	UserOpenID          string  `json:"userOpenId"`
	UserName            *string `json:"userName"`
	IsOwner             bool    `json:"isOwner"`
	Content             string  `json:"content"`
	Source              string  `json:"source"`
	TargetMemoryID      *int64  `json:"targetMemoryId"`
	TargetMemoryContent *string `json:"targetMemoryContent"`
	Status              string  `json:"status"`
	CardID              *string `json:"cardId"`
	CreatedAt           int64   `json:"createdAt"`
	ExpiresAt           int64   `json:"expiresAt"`
	ResolvedAt          *int64  `json:"resolvedAt"`
}

type RepoSyncState struct {
	RepoName     string `json:"repoName"`
	LastSyncedAt int64  `json:"lastSyncedAt"`
	Branch       string `json:"branch"`
}

type IndexStats struct {
	Done    int `json:"done"`
	Pending int `json:"pending"`
	Failed  int `json:"failed"`
}

type DocumentItem struct {
	ID             int64   `json:"id"`
	Kind           string  `json:"kind"`
	Name           string  `json:"name"`
	UploaderOpenID string  `json:"uploaderOpenId"`
	UploaderName   *string `json:"uploaderName"`
	RepoName       *string `json:"repoName"`
	RepoBranch     *string `json:"repoBranch"`
	FilePath       *string `json:"filePath"`
	Status         string  `json:"status"`
	ChunkCount     int     `json:"chunkCount"`
	CreatedAt      int64   `json:"createdAt"`
	UpdatedAt      int64   `json:"updatedAt"`
}

type DocumentDetail struct {
	DocumentItem
	Content string `json:"content"`
}

type SpeakerInfo struct {
	OpenID string  `json:"openId"`
	Name   *string `json:"name"`
}

type ConversationListItem struct {
	TopicID         string        `json:"topicId"`
	ChatID          string        `json:"chatId"`
	ChatType        string        `json:"chatType"`
	Title           *string       `json:"title"`
	CreatedAt       int64         `json:"createdAt"`
	LastMessageAt   int64         `json:"lastMessageAt"`
	LastExtractedAt *int64        `json:"lastExtractedAt"`
	HasSummary      bool          `json:"hasSummary"`
	MessageCount    int           `json:"messageCount"`
	Speakers        []SpeakerInfo `json:"speakers"`
	Preview         string        `json:"preview"`
}

type ConversationMessage struct {
	ID           int64   `json:"id"`
	MessageID    *string `json:"messageId"`
	Role         string  `json:"role"`
	SenderOpenID *string `json:"senderOpenId"`
	SenderName   *string `json:"senderName"`
	Content      string  `json:"content"`
	CreatedAt    int64   `json:"createdAt"`
}

type ConversationDetail struct {
	TopicID               string                `json:"topicId"`
	ChatID                string                `json:"chatId"`
	ChatType              string                `json:"chatType"`
	Title                 *string               `json:"title"`
	CreatedAt             int64                 `json:"createdAt"`
	LastMessageAt         int64                 `json:"lastMessageAt"`
	LastExtractedAt       *int64                `json:"lastExtractedAt"`
	Summary               *string               `json:"summary"`
	SummaryUntilMessageID *int64                `json:"summaryUntilMessageId"`
	Messages              []ConversationMessage `json:"messages"`
}

func Open(dbPath string) (*Store, error) {
	if err := os.MkdirAll(filepath.Dir(dbPath), 0o755); err != nil {
		return nil, fmt.Errorf("create db directory: %w", err)
	}
	dsn := fmt.Sprintf("file:%s?_pragma=journal_mode(WAL)&_pragma=foreign_keys(ON)&_pragma=busy_timeout(5000)", dbPath)
	sqlDB, err := sql.Open("sqlite", dsn)
	if err != nil {
		return nil, fmt.Errorf("open sqlite: %w", err)
	}
	sqlDB.SetMaxOpenConns(1)
	if err := ensureSchema(sqlDB); err != nil {
		_ = sqlDB.Close()
		return nil, err
	}
	return &Store{sqlDB: sqlDB}, nil
}

func (s *Store) Close() error {
	return s.sqlDB.Close()
}

func ensureSchema(db *sql.DB) error {
	_, err := db.Exec(`
		CREATE TABLE IF NOT EXISTS bot_meta (
			key TEXT PRIMARY KEY,
			value TEXT NOT NULL
		);
		CREATE TABLE IF NOT EXISTS group_cache_meta (
			chat_id TEXT PRIMARY KEY,
			fetched_at INTEGER NOT NULL
		);
		CREATE TABLE IF NOT EXISTS group_members_cache (
			chat_id TEXT NOT NULL,
			open_id TEXT NOT NULL,
			name TEXT,
			PRIMARY KEY (chat_id, open_id)
		);
		CREATE TABLE IF NOT EXISTS conversations (
			topic_id TEXT PRIMARY KEY,
			chat_id TEXT NOT NULL,
			chat_type TEXT NOT NULL,
			title TEXT,
			created_at INTEGER NOT NULL,
			last_message_at INTEGER NOT NULL,
			last_extracted_at INTEGER,
			last_extracted_message_id INTEGER,
			summary TEXT,
			summary_until_message_id INTEGER
		);
		CREATE TABLE IF NOT EXISTS conversation_messages (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			topic_id TEXT NOT NULL REFERENCES conversations(topic_id) ON DELETE CASCADE,
			message_id TEXT,
			role TEXT NOT NULL,
			sender_open_id TEXT,
			sender_name TEXT,
			content TEXT NOT NULL,
			created_at INTEGER NOT NULL
		);
		CREATE TABLE IF NOT EXISTS rate_limit_events (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			open_id TEXT NOT NULL,
			created_at INTEGER NOT NULL
		);
		CREATE TABLE IF NOT EXISTS documents (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			kind TEXT NOT NULL,
			name TEXT NOT NULL,
			uploader_open_id TEXT NOT NULL,
			repo_name TEXT,
			repo_branch TEXT,
			file_path TEXT,
			content TEXT NOT NULL,
			status TEXT NOT NULL DEFAULT 'pending',
			card_id TEXT,
			created_at INTEGER NOT NULL,
			updated_at INTEGER NOT NULL
		);
		CREATE TABLE IF NOT EXISTS repo_sync_state (
			repo_name TEXT PRIMARY KEY,
			last_synced_at INTEGER NOT NULL,
			branch TEXT NOT NULL
		);
		CREATE TABLE IF NOT EXISTS document_chunks (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			document_id INTEGER NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
			chunk_index INTEGER NOT NULL,
			content TEXT NOT NULL,
			start_line INTEGER NOT NULL,
			end_line INTEGER NOT NULL,
			section_path TEXT,
			has_embedding INTEGER NOT NULL DEFAULT 1,
			embedding BLOB NOT NULL
		);
		CREATE TABLE IF NOT EXISTS index_jobs (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			document_id INTEGER NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
			status TEXT NOT NULL DEFAULT 'pending',
			created_at INTEGER NOT NULL,
			completed_at INTEGER,
			notify_chat_id TEXT,
			notify_topic_id TEXT
		);
		CREATE TABLE IF NOT EXISTS memories (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			user_open_id TEXT NOT NULL,
			content TEXT NOT NULL,
			created_at INTEGER NOT NULL,
			updated_at INTEGER NOT NULL
		);
		CREATE TABLE IF NOT EXISTS memory_proposals (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			user_open_id TEXT NOT NULL,
			content TEXT NOT NULL,
			source TEXT NOT NULL,
			target_memory_id INTEGER,
			status TEXT NOT NULL DEFAULT 'pending',
			card_id TEXT,
			created_at INTEGER NOT NULL,
			expires_at INTEGER NOT NULL,
			resolved_at INTEGER
		);
		CREATE TABLE IF NOT EXISTS escalations (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			topic_id TEXT NOT NULL,
			chat_id TEXT NOT NULL,
			chat_type TEXT NOT NULL,
			message_id TEXT,
			asker_open_id TEXT NOT NULL,
			asker_name TEXT,
			question TEXT NOT NULL,
			reason TEXT NOT NULL,
			status TEXT NOT NULL DEFAULT 'open',
			resolution_note TEXT,
			created_at INTEGER NOT NULL,
			resolved_at INTEGER
		);
		CREATE INDEX IF NOT EXISTS idx_escalations_status ON escalations(status, created_at);
	`)
	if err != nil {
		return err
	}
	if err := ensureColumn(db, "conversations", "last_extracted_message_id", "INTEGER"); err != nil {
		return err
	}
	if err := ensureColumn(db, "conversations", "title", "TEXT"); err != nil {
		return err
	}
	if err := ensureColumn(db, "documents", "card_id", "TEXT"); err != nil {
		return err
	}
	return nil
}

func ensureColumn(db *sql.DB, table, column, colType string) error {
	rows, err := db.Query(fmt.Sprintf("PRAGMA table_info(%s)", table))
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var cid int
		var name, ctype string
		var notnull int
		var dflt sql.NullString
		var pk int
		if err := rows.Scan(&cid, &name, &ctype, &notnull, &dflt, &pk); err != nil {
			return err
		}
		if name == column {
			return nil
		}
	}
	_, err = db.Exec(fmt.Sprintf("ALTER TABLE %s ADD COLUMN %s %s", table, column, colType))
	return err
}

func (s *Store) ExpirePendingProposals(nowMs int64) error {
	_, err := s.sqlDB.Exec(
		`UPDATE memory_proposals SET status = 'expired', resolved_at = ? WHERE status = 'pending' AND expires_at <= ?`,
		nowMs, nowMs,
	)
	return err
}

func (s *Store) GetCounts(nowMs int64) (Counts, error) {
	if err := s.ExpirePendingProposals(nowMs); err != nil {
		return Counts{}, err
	}
	var c Counts
	if err := s.sqlDB.QueryRow(`SELECT COUNT(*) FROM memory_proposals WHERE status = 'pending'`).Scan(&c.PendingProposals); err != nil {
		return Counts{}, err
	}
	if err := s.sqlDB.QueryRow(`SELECT COUNT(*) FROM index_jobs WHERE status = 'pending'`).Scan(&c.PendingIndexJobs); err != nil {
		return Counts{}, err
	}
	if err := s.sqlDB.QueryRow(`SELECT COUNT(*) FROM index_jobs WHERE status = 'failed'`).Scan(&c.FailedIndexJobs); err != nil {
		return Counts{}, err
	}
	if err := s.sqlDB.QueryRow(`SELECT COUNT(*) FROM escalations WHERE status = 'open'`).Scan(&c.OpenEscalations); err != nil {
		return Counts{}, err
	}
	return c, nil
}

func (s *Store) resolveNames() (map[string]string, error) {
	names := make(map[string]string)
	rows, err := s.sqlDB.Query(`SELECT open_id, name FROM group_members_cache WHERE name IS NOT NULL AND name != ''`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var openID, name string
		if err := rows.Scan(&openID, &name); err != nil {
			return nil, err
		}
		names[openID] = name
	}

	msgRows, err := s.sqlDB.Query(`SELECT DISTINCT sender_open_id, sender_name FROM conversation_messages WHERE sender_open_id IS NOT NULL AND sender_name IS NOT NULL AND sender_name != ''`)
	if err != nil {
		return nil, err
	}
	defer msgRows.Close()
	for msgRows.Next() {
		var openID, name string
		if err := msgRows.Scan(&openID, &name); err != nil {
			return nil, err
		}
		if _, exists := names[openID]; !exists {
			names[openID] = name
		}
	}
	return names, nil
}

func (s *Store) ListMemories(ownerOpenID, userFilter, q string) ([]MemoryItem, []KnownUser, error) {
	names, err := s.resolveNames()
	if err != nil {
		return nil, nil, err
	}

	var args []any
	var clauses []string
	if userFilter != "" {
		clauses = append(clauses, "user_open_id = ?")
		args = append(args, userFilter)
	}
	if trimmed := strings.TrimSpace(q); trimmed != "" {
		like := "%" + trimmed + "%"
		clauses = append(clauses, "(content LIKE ? OR user_open_id LIKE ?)")
		args = append(args, like, like)
	}
	query := `SELECT id, user_open_id, content, created_at, updated_at FROM memories`
	if len(clauses) > 0 {
		query += " WHERE " + strings.Join(clauses, " AND ")
	}
	query += " ORDER BY updated_at DESC, id DESC"

	rows, err := s.sqlDB.Query(query, args...)
	if err != nil {
		return nil, nil, err
	}
	defer rows.Close()

	memories := []MemoryItem{}
	for rows.Next() {
		var m MemoryItem
		if err := rows.Scan(&m.ID, &m.UserOpenID, &m.Content, &m.CreatedAt, &m.UpdatedAt); err != nil {
			return nil, nil, err
		}
		m.IsOwner = m.UserOpenID == ownerOpenID
		if name, ok := names[m.UserOpenID]; ok {
			n := name
			m.UserName = &n
		}
		memories = append(memories, m)
	}

	users, err := s.listKnownUsers(ownerOpenID, names)
	if err != nil {
		return nil, nil, err
	}
	return memories, users, nil
}

func (s *Store) listKnownUsers(ownerOpenID string, names map[string]string) ([]KnownUser, error) {
	counts := make(map[string]int)
	if ownerOpenID != "" {
		counts[ownerOpenID] = 0
	}
	for openID := range names {
		if _, exists := counts[openID]; !exists {
			counts[openID] = 0
		}
	}
	rows, err := s.sqlDB.Query(`SELECT user_open_id, COUNT(*) FROM memories GROUP BY user_open_id`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var openID string
		var cnt int
		if err := rows.Scan(&openID, &cnt); err != nil {
			return nil, err
		}
		counts[openID] = cnt
	}

	users := make([]KnownUser, 0, len(counts))
	for openID, cnt := range counts {
		var namePtr *string
		if name, ok := names[openID]; ok {
			n := name
			namePtr = &n
		}
		users = append(users, KnownUser{
			OpenID:      openID,
			Name:        namePtr,
			IsOwner:     openID == ownerOpenID,
			MemoryCount: cnt,
		})
	}
	sort.Slice(users, func(i, j int) bool {
		if users[i].IsOwner != users[j].IsOwner {
			return users[i].IsOwner
		}
		if users[i].MemoryCount != users[j].MemoryCount {
			return users[i].MemoryCount > users[j].MemoryCount
		}
		return users[i].OpenID < users[j].OpenID
	})
	return users, nil
}

func (s *Store) CreateMemory(ownerOpenID, userOpenID, content string, nowMs int64) (MemoryItem, error) {
	res, err := s.sqlDB.Exec(
		`INSERT INTO memories (user_open_id, content, created_at, updated_at) VALUES (?, ?, ?, ?)`,
		userOpenID, content, nowMs, nowMs,
	)
	if err != nil {
		return MemoryItem{}, err
	}
	id, err := res.LastInsertId()
	if err != nil {
		return MemoryItem{}, err
	}
	names, _ := s.resolveNames()
	var namePtr *string
	if n, ok := names[userOpenID]; ok {
		copyName := n
		namePtr = &copyName
	}
	return MemoryItem{
		ID:         id,
		UserOpenID: userOpenID,
		UserName:   namePtr,
		IsOwner:    userOpenID == ownerOpenID,
		Content:    content,
		CreatedAt:  nowMs,
		UpdatedAt:  nowMs,
	}, nil
}

func (s *Store) UpdateMemory(ownerOpenID string, id int64, content string, nowMs int64) (MemoryItem, error) {
	res, err := s.sqlDB.Exec(`UPDATE memories SET content = ?, updated_at = ? WHERE id = ?`, content, nowMs, id)
	if err != nil {
		return MemoryItem{}, err
	}
	affected, _ := res.RowsAffected()
	if affected == 0 {
		return MemoryItem{}, ErrNotFound
	}
	var m MemoryItem
	if err := s.sqlDB.QueryRow(
		`SELECT id, user_open_id, content, created_at, updated_at FROM memories WHERE id = ?`, id,
	).Scan(&m.ID, &m.UserOpenID, &m.Content, &m.CreatedAt, &m.UpdatedAt); err != nil {
		return MemoryItem{}, err
	}
	m.IsOwner = m.UserOpenID == ownerOpenID
	if names, err := s.resolveNames(); err == nil {
		if n, ok := names[m.UserOpenID]; ok {
			copyName := n
			m.UserName = &copyName
		}
	}
	return m, nil
}

func (s *Store) DeleteMemory(id int64) error {
	res, err := s.sqlDB.Exec(`DELETE FROM memories WHERE id = ?`, id)
	if err != nil {
		return err
	}
	affected, _ := res.RowsAffected()
	if affected == 0 {
		return ErrNotFound
	}
	return nil
}

func (s *Store) ListProposals(ownerOpenID, mode string, nowMs int64) ([]ProposalItem, error) {
	if err := s.ExpirePendingProposals(nowMs); err != nil {
		return nil, err
	}
	names, err := s.resolveNames()
	if err != nil {
		return nil, err
	}

	where := "p.status = 'pending'"
	order := "p.created_at DESC, p.id DESC"
	if mode == "history" {
		where = "p.status != 'pending'"
		order = "COALESCE(p.resolved_at, p.created_at) DESC, p.id DESC"
	}

	query := fmt.Sprintf(`
		SELECT
			p.id, p.user_open_id, p.content, p.source, p.target_memory_id,
			m.content AS target_content,
			p.status, p.card_id, p.created_at, p.expires_at, p.resolved_at
		FROM memory_proposals p
		LEFT JOIN memories m ON m.id = p.target_memory_id
		WHERE %s
		ORDER BY %s
	`, where, order)

	rows, err := s.sqlDB.Query(query)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	proposals := []ProposalItem{}
	for rows.Next() {
		var p ProposalItem
		var targetID sql.NullInt64
		var targetContent sql.NullString
		var cardID sql.NullString
		var resolvedAt sql.NullInt64
		if err := rows.Scan(
			&p.ID, &p.UserOpenID, &p.Content, &p.Source, &targetID,
			&targetContent, &p.Status, &cardID, &p.CreatedAt, &p.ExpiresAt, &resolvedAt,
		); err != nil {
			return nil, err
		}
		if targetID.Valid {
			v := targetID.Int64
			p.TargetMemoryID = &v
		}
		if targetContent.Valid {
			v := targetContent.String
			p.TargetMemoryContent = &v
		}
		if cardID.Valid {
			v := cardID.String
			p.CardID = &v
		}
		if resolvedAt.Valid {
			v := resolvedAt.Int64
			p.ResolvedAt = &v
		}
		p.IsOwner = p.UserOpenID == ownerOpenID
		if n, ok := names[p.UserOpenID]; ok {
			copyName := n
			p.UserName = &copyName
		}
		proposals = append(proposals, p)
	}
	return proposals, nil
}

func (s *Store) ApproveProposal(id int64, editedContent *string, nowMs int64) (hasCard bool, err error) {
	tx, err := s.sqlDB.Begin()
	if err != nil {
		return false, err
	}
	defer func() { _ = tx.Rollback() }()

	if _, err := tx.Exec(
		`UPDATE memory_proposals SET status = 'expired', resolved_at = ? WHERE status = 'pending' AND expires_at <= ?`,
		nowMs, nowMs,
	); err != nil {
		return false, err
	}

	var userOpenID, content, status string
	var targetID sql.NullInt64
	var cardID sql.NullString
	err = tx.QueryRow(
		`SELECT user_open_id, content, status, target_memory_id, card_id FROM memory_proposals WHERE id = ?`, id,
	).Scan(&userOpenID, &content, &status, &targetID, &cardID)
	if errors.Is(err, sql.ErrNoRows) {
		return false, ErrNotFound
	}
	if err != nil {
		return false, err
	}
	if status != "pending" {
		return false, ErrConflict
	}

	finalContent := content
	if editedContent != nil && strings.TrimSpace(*editedContent) != "" {
		finalContent = strings.TrimSpace(*editedContent)
	}

	if targetID.Valid {
		res, err := tx.Exec(`UPDATE memories SET content = ?, updated_at = ? WHERE id = ?`, finalContent, nowMs, targetID.Int64)
		if err != nil {
			return false, err
		}
		affected, _ := res.RowsAffected()
		if affected == 0 {
			if _, err := tx.Exec(
				`INSERT INTO memories (user_open_id, content, created_at, updated_at) VALUES (?, ?, ?, ?)`,
				userOpenID, finalContent, nowMs, nowMs,
			); err != nil {
				return false, err
			}
		}
	} else {
		if _, err := tx.Exec(
			`INSERT INTO memories (user_open_id, content, created_at, updated_at) VALUES (?, ?, ?, ?)`,
			userOpenID, finalContent, nowMs, nowMs,
		); err != nil {
			return false, err
		}
	}

	if _, err := tx.Exec(
		`UPDATE memory_proposals SET status = 'accepted', content = ?, resolved_at = ? WHERE id = ?`,
		finalContent, nowMs, id,
	); err != nil {
		return false, err
	}

	if err := tx.Commit(); err != nil {
		return false, err
	}
	return cardID.Valid && cardID.String != "", nil
}

func (s *Store) RejectProposal(id int64, nowMs int64) (hasCard bool, err error) {
	tx, err := s.sqlDB.Begin()
	if err != nil {
		return false, err
	}
	defer func() { _ = tx.Rollback() }()

	var status string
	var cardID sql.NullString
	err = tx.QueryRow(`SELECT status, card_id FROM memory_proposals WHERE id = ?`, id).Scan(&status, &cardID)
	if errors.Is(err, sql.ErrNoRows) {
		return false, ErrNotFound
	}
	if err != nil {
		return false, err
	}
	if status != "pending" {
		return false, ErrConflict
	}

	if _, err := tx.Exec(`UPDATE memory_proposals SET status = 'rejected', resolved_at = ? WHERE id = ?`, nowMs, id); err != nil {
		return false, err
	}
	if err := tx.Commit(); err != nil {
		return false, err
	}
	return cardID.Valid && cardID.String != "", nil
}

func (s *Store) AdoptProposal(id int64, editedContent *string, nowMs int64) (int64, error) {
	tx, err := s.sqlDB.Begin()
	if err != nil {
		return 0, err
	}
	defer func() { _ = tx.Rollback() }()

	var userOpenID, content, status string
	var targetID sql.NullInt64
	err = tx.QueryRow(
		`SELECT user_open_id, content, status, target_memory_id FROM memory_proposals WHERE id = ?`, id,
	).Scan(&userOpenID, &content, &status, &targetID)
	if errors.Is(err, sql.ErrNoRows) {
		return 0, ErrNotFound
	}
	if err != nil {
		return 0, err
	}
	if status != "expired" && status != "rejected" {
		return 0, ErrConflict
	}

	finalContent := content
	if editedContent != nil && strings.TrimSpace(*editedContent) != "" {
		finalContent = strings.TrimSpace(*editedContent)
	}

	var memoryID int64
	if targetID.Valid {
		res, err := tx.Exec(`UPDATE memories SET content = ?, updated_at = ? WHERE id = ?`, finalContent, nowMs, targetID.Int64)
		if err != nil {
			return 0, err
		}
		if affected, _ := res.RowsAffected(); affected > 0 {
			memoryID = targetID.Int64
		}
	}
	if memoryID == 0 {
		res, err := tx.Exec(
			`INSERT INTO memories (user_open_id, content, created_at, updated_at) VALUES (?, ?, ?, ?)`,
			userOpenID, finalContent, nowMs, nowMs,
		)
		if err != nil {
			return 0, err
		}
		memoryID, err = res.LastInsertId()
		if err != nil {
			return 0, err
		}
	}

	if _, err := tx.Exec(
		`UPDATE memory_proposals SET status = 'accepted', content = ?, resolved_at = ? WHERE id = ?`,
		finalContent, nowMs, id,
	); err != nil {
		return 0, err
	}
	if err := tx.Commit(); err != nil {
		return 0, err
	}
	return memoryID, nil
}

func (s *Store) BatchResolveProposals(ids []int64, action string, nowMs int64) (int, []int64, error) {
	if action != "approve" && action != "reject" {
		return 0, nil, ErrConflict
	}
	resolved := 0
	var cardProposalIDs []int64
	seen := make(map[int64]bool, len(ids))
	for _, id := range ids {
		if seen[id] {
			continue
		}
		seen[id] = true
		var hasCard bool
		var err error
		if action == "approve" {
			hasCard, err = s.ApproveProposal(id, nil, nowMs)
		} else {
			hasCard, err = s.RejectProposal(id, nowMs)
		}
		if errors.Is(err, ErrNotFound) || errors.Is(err, ErrConflict) {
			continue
		}
		if err != nil {
			return resolved, cardProposalIDs, err
		}
		resolved++
		if hasCard {
			cardProposalIDs = append(cardProposalIDs, id)
		}
	}
	return resolved, cardProposalIDs, nil
}

func (s *Store) ListRepoSyncStates() ([]RepoSyncState, error) {
	rows, err := s.sqlDB.Query(`SELECT repo_name, last_synced_at, branch FROM repo_sync_state ORDER BY repo_name ASC`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []RepoSyncState{}
	for rows.Next() {
		var r RepoSyncState
		if err := rows.Scan(&r.RepoName, &r.LastSyncedAt, &r.Branch); err != nil {
			return nil, err
		}
		out = append(out, r)
	}
	return out, nil
}

func (s *Store) GetIndexStats() (IndexStats, error) {
	rows, err := s.sqlDB.Query(`SELECT status, COUNT(*) FROM index_jobs GROUP BY status`)
	if err != nil {
		return IndexStats{}, err
	}
	defer rows.Close()
	var stats IndexStats
	for rows.Next() {
		var status string
		var cnt int
		if err := rows.Scan(&status, &cnt); err != nil {
			return IndexStats{}, err
		}
		switch status {
		case "done":
			stats.Done = cnt
		case "pending":
			stats.Pending = cnt
		case "failed":
			stats.Failed = cnt
		}
	}
	return stats, nil
}

func (s *Store) ListDocuments(kind, q string) ([]DocumentItem, error) {
	names, err := s.resolveNames()
	if err != nil {
		return nil, err
	}

	var clauses []string
	var args []any
	if kind != "" && kind != "all" {
		clauses = append(clauses, "d.kind = ?")
		args = append(args, kind)
	}
	if trimmed := strings.TrimSpace(q); trimmed != "" {
		like := "%" + trimmed + "%"
		clauses = append(clauses, "(d.name LIKE ? OR COALESCE(d.file_path, '') LIKE ?)")
		args = append(args, like, like)
	}

	query := `
		SELECT
			d.id, d.kind, d.name, d.uploader_open_id,
			d.repo_name, d.repo_branch, d.file_path,
			d.status, COUNT(c.id) AS chunk_count,
			d.created_at, d.updated_at
		FROM documents d
		LEFT JOIN document_chunks c ON c.document_id = d.id
	`
	if len(clauses) > 0 {
		query += " WHERE " + strings.Join(clauses, " AND ")
	}
	query += " GROUP BY d.id ORDER BY d.updated_at DESC, d.id DESC"

	rows, err := s.sqlDB.Query(query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	docs := []DocumentItem{}
	for rows.Next() {
		var d DocumentItem
		var repoName, repoBranch, filePath sql.NullString
		if err := rows.Scan(
			&d.ID, &d.Kind, &d.Name, &d.UploaderOpenID,
			&repoName, &repoBranch, &filePath,
			&d.Status, &d.ChunkCount, &d.CreatedAt, &d.UpdatedAt,
		); err != nil {
			return nil, err
		}
		if repoName.Valid {
			v := repoName.String
			d.RepoName = &v
		}
		if repoBranch.Valid {
			v := repoBranch.String
			d.RepoBranch = &v
		}
		if filePath.Valid {
			v := filePath.String
			d.FilePath = &v
		}
		if n, ok := names[d.UploaderOpenID]; ok {
			copyName := n
			d.UploaderName = &copyName
		}
		docs = append(docs, d)
	}
	return docs, nil
}

func (s *Store) GetDocument(id int64) (DocumentDetail, error) {
	names, err := s.resolveNames()
	if err != nil {
		return DocumentDetail{}, err
	}
	var d DocumentDetail
	var repoName, repoBranch, filePath sql.NullString
	err = s.sqlDB.QueryRow(`
		SELECT
			d.id, d.kind, d.name, d.uploader_open_id,
			d.repo_name, d.repo_branch, d.file_path,
			d.status, (SELECT COUNT(*) FROM document_chunks c WHERE c.document_id = d.id) AS chunk_count,
			d.created_at, d.updated_at, d.content
		FROM documents d
		WHERE d.id = ?
	`, id).Scan(
		&d.ID, &d.Kind, &d.Name, &d.UploaderOpenID,
		&repoName, &repoBranch, &filePath,
		&d.Status, &d.ChunkCount, &d.CreatedAt, &d.UpdatedAt, &d.Content,
	)
	if errors.Is(err, sql.ErrNoRows) {
		return DocumentDetail{}, ErrNotFound
	}
	if err != nil {
		return DocumentDetail{}, err
	}
	if repoName.Valid {
		v := repoName.String
		d.RepoName = &v
	}
	if repoBranch.Valid {
		v := repoBranch.String
		d.RepoBranch = &v
	}
	if filePath.Valid {
		v := filePath.String
		d.FilePath = &v
	}
	if n, ok := names[d.UploaderOpenID]; ok {
		copyName := n
		d.UploaderName = &copyName
	}
	return d, nil
}

func (s *Store) UploadOwnerDocument(ownerOpenID, name, content string, nowMs int64) (int64, error) {
	tx, err := s.sqlDB.Begin()
	if err != nil {
		return 0, err
	}
	defer func() { _ = tx.Rollback() }()

	var existingID int64
	err = tx.QueryRow(
		`SELECT id FROM documents WHERE kind = 'owner' AND uploader_open_id = ? AND name = ?`,
		ownerOpenID, name,
	).Scan(&existingID)
	if err == nil {
		if _, err := tx.Exec(`DELETE FROM documents WHERE id = ?`, existingID); err != nil {
			return 0, err
		}
	} else if !errors.Is(err, sql.ErrNoRows) {
		return 0, err
	}

	res, err := tx.Exec(`
		INSERT INTO documents (kind, name, uploader_open_id, repo_name, repo_branch, file_path, content, status, created_at, updated_at)
		VALUES ('owner', ?, ?, NULL, NULL, NULL, ?, 'pending', ?, ?)
	`, name, ownerOpenID, content, nowMs, nowMs)
	if err != nil {
		return 0, err
	}
	docID, err := res.LastInsertId()
	if err != nil {
		return 0, err
	}
	if _, err := tx.Exec(
		`INSERT INTO index_jobs (document_id, status, created_at, notify_chat_id, notify_topic_id) VALUES (?, 'pending', ?, NULL, NULL)`,
		docID, nowMs,
	); err != nil {
		return 0, err
	}
	if err := tx.Commit(); err != nil {
		return 0, err
	}
	return docID, nil
}

func (s *Store) PromoteDocument(id, nowMs int64) (DocumentCardInfo, error) {
	var info DocumentCardInfo
	var cardID sql.NullString
	err := s.sqlDB.QueryRow(
		`SELECT name, uploader_open_id, card_id FROM documents WHERE id = ? AND kind = 'supplementary'`,
		id,
	).Scan(&info.Name, &info.UploaderOpenID, &cardID)
	if errors.Is(err, sql.ErrNoRows) {
		return DocumentCardInfo{}, ErrNotFound
	}
	if err != nil {
		return DocumentCardInfo{}, err
	}
	if cardID.Valid {
		info.CardID = cardID.String
	}

	res, err := s.sqlDB.Exec(
		`UPDATE documents SET kind = 'promoted', updated_at = ? WHERE id = ? AND kind = 'supplementary'`,
		nowMs, id,
	)
	if err != nil {
		return DocumentCardInfo{}, err
	}
	affected, _ := res.RowsAffected()
	if affected == 0 {
		return DocumentCardInfo{}, ErrNotFound
	}
	return info, nil
}

func (s *Store) DeleteDocument(id int64) (DocumentCardInfo, error) {
	var info DocumentCardInfo
	var cardID sql.NullString
	err := s.sqlDB.QueryRow(
		`SELECT name, uploader_open_id, card_id FROM documents WHERE id = ?`,
		id,
	).Scan(&info.Name, &info.UploaderOpenID, &cardID)
	if errors.Is(err, sql.ErrNoRows) {
		return DocumentCardInfo{}, ErrNotFound
	}
	if err != nil {
		return DocumentCardInfo{}, err
	}
	if cardID.Valid {
		info.CardID = cardID.String
	}

	res, err := s.sqlDB.Exec(`DELETE FROM documents WHERE id = ?`, id)
	if err != nil {
		return DocumentCardInfo{}, err
	}
	affected, _ := res.RowsAffected()
	if affected == 0 {
		return DocumentCardInfo{}, ErrNotFound
	}
	return info, nil
}

func (s *Store) RequeueIndexJobs(scope string, nowMs int64) (int, error) {
	tx, err := s.sqlDB.Begin()
	if err != nil {
		return 0, err
	}
	defer func() { _ = tx.Rollback() }()

	if scope == "failed" {
		if _, err := tx.Exec(`
			UPDATE documents SET status = 'pending', updated_at = ?
			WHERE id IN (SELECT document_id FROM index_jobs WHERE status = 'failed')
		`, nowMs); err != nil {
			return 0, err
		}
		res, err := tx.Exec(`UPDATE index_jobs SET status = 'pending', completed_at = NULL WHERE status = 'failed'`)
		if err != nil {
			return 0, err
		}
		affected, _ := res.RowsAffected()
		if err := tx.Commit(); err != nil {
			return 0, err
		}
		return int(affected), nil
	}

	// scope == "all": invalidate vector embeddings while keeping lexical FTS5 chunks live until rebuilt.
	if _, err := tx.Exec(`UPDATE document_chunks SET has_embedding = 0, embedding = X''`); err != nil {
		return 0, err
	}
	if _, err := tx.Exec(`DELETE FROM index_jobs WHERE status IN ('pending', 'failed')`); err != nil {
		return 0, err
	}
	if _, err := tx.Exec(`UPDATE documents SET status = 'pending', updated_at = ?`, nowMs); err != nil {
		return 0, err
	}
	res, err := tx.Exec(`
		INSERT INTO index_jobs (document_id, status, created_at, notify_chat_id, notify_topic_id)
		SELECT id, 'pending', ?, NULL, NULL FROM documents ORDER BY id ASC
	`, nowMs)
	if err != nil {
		return 0, err
	}
	affected, _ := res.RowsAffected()
	if err := tx.Commit(); err != nil {
		return 0, err
	}
	return int(affected), nil
}

func (s *Store) ListConversations(q, chatType string) ([]ConversationListItem, error) {
	names, err := s.resolveNames()
	if err != nil {
		return nil, err
	}

	var clauses []string
	var args []any
	if chatType != "" && chatType != "all" {
		clauses = append(clauses, "c.chat_type = ?")
		args = append(args, chatType)
	}
	if trimmed := strings.TrimSpace(q); trimmed != "" {
		like := "%" + trimmed + "%"
		clauses = append(clauses, `(
			c.topic_id LIKE ?
			OR COALESCE(c.title, '') LIKE ?
			OR COALESCE(c.summary, '') LIKE ?
			OR EXISTS (
				SELECT 1 FROM conversation_messages m
				WHERE m.topic_id = c.topic_id
				  AND (m.content LIKE ? OR COALESCE(m.sender_name, '') LIKE ? OR COALESCE(m.sender_open_id, '') LIKE ?)
			)
		)`)
		args = append(args, like, like, like, like, like, like)
	}

	query := `
		SELECT
			c.topic_id, c.chat_id, c.chat_type, c.title, c.created_at, c.last_message_at,
			c.last_extracted_at,
			CASE WHEN c.summary IS NOT NULL AND c.summary != '' THEN 1 ELSE 0 END AS has_summary,
			(SELECT COUNT(*) FROM conversation_messages m WHERE m.topic_id = c.topic_id) AS msg_count,
			COALESCE((SELECT m.content FROM conversation_messages m WHERE m.topic_id = c.topic_id ORDER BY m.id DESC LIMIT 1), '') AS preview
		FROM conversations c
	`
	if len(clauses) > 0 {
		query += " WHERE " + strings.Join(clauses, " AND ")
	}
	query += " ORDER BY c.last_message_at DESC LIMIT 200"

	rows, err := s.sqlDB.Query(query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	items := []ConversationListItem{}
	for rows.Next() {
		var item ConversationListItem
		var title sql.NullString
		var lastExtracted sql.NullInt64
		var hasSummary int
		if err := rows.Scan(
			&item.TopicID, &item.ChatID, &item.ChatType, &title, &item.CreatedAt, &item.LastMessageAt,
			&lastExtracted, &hasSummary, &item.MessageCount, &item.Preview,
		); err != nil {
			return nil, err
		}
		if title.Valid && strings.TrimSpace(title.String) != "" {
			v := strings.TrimSpace(title.String)
			item.Title = &v
		}
		if lastExtracted.Valid {
			v := lastExtracted.Int64
			item.LastExtractedAt = &v
		}
		item.HasSummary = hasSummary == 1
		item.Speakers = []SpeakerInfo{}
		items = append(items, item)
	}

	if len(items) > 0 {
		placeholders := make([]string, len(items))
		topicArgs := make([]any, len(items))
		indexByTopic := make(map[string]int, len(items))
		for i := range items {
			placeholders[i] = "?"
			topicArgs[i] = items[i].TopicID
			indexByTopic[items[i].TopicID] = i
		}
		spQuery := fmt.Sprintf(`
			SELECT DISTINCT topic_id, sender_open_id, sender_name
			FROM conversation_messages
			WHERE topic_id IN (%s) AND role = 'user' AND sender_open_id IS NOT NULL
			ORDER BY topic_id ASC, sender_open_id ASC
		`, strings.Join(placeholders, ","))
		spRows, err := s.sqlDB.Query(spQuery, topicArgs...)
		if err != nil {
			return nil, err
		}
		defer spRows.Close()

		seenByTopic := make(map[string]map[string]bool, len(items))
		for spRows.Next() {
			var topicID, openID string
			var senderName sql.NullString
			if err := spRows.Scan(&topicID, &openID, &senderName); err != nil {
				return nil, err
			}
			idx, ok := indexByTopic[topicID]
			if !ok {
				continue
			}
			seen := seenByTopic[topicID]
			if seen == nil {
				seen = make(map[string]bool)
				seenByTopic[topicID] = seen
			}
			if seen[openID] {
				continue
			}
			seen[openID] = true
			var namePtr *string
			if senderName.Valid && senderName.String != "" {
				v := senderName.String
				namePtr = &v
			} else if n, ok := names[openID]; ok {
				copyName := n
				namePtr = &copyName
			}
			items[idx].Speakers = append(items[idx].Speakers, SpeakerInfo{OpenID: openID, Name: namePtr})
		}
	}

	return items, nil
}

func (s *Store) DeleteConversation(topicID string) error {
	res, err := s.sqlDB.Exec(`DELETE FROM conversations WHERE topic_id = ?`, topicID)
	if err != nil {
		return err
	}
	affected, _ := res.RowsAffected()
	if affected == 0 {
		return ErrNotFound
	}
	return nil
}

func (s *Store) BatchDeleteConversations(topicIDs []string) (int, error) {
	tx, err := s.sqlDB.Begin()
	if err != nil {
		return 0, err
	}
	defer func() { _ = tx.Rollback() }()

	deleted := 0
	seen := make(map[string]bool, len(topicIDs))
	for _, id := range topicIDs {
		trimmed := strings.TrimSpace(id)
		if trimmed == "" || seen[trimmed] {
			continue
		}
		seen[trimmed] = true
		res, err := tx.Exec(`DELETE FROM conversations WHERE topic_id = ?`, trimmed)
		if err != nil {
			return deleted, err
		}
		if affected, _ := res.RowsAffected(); affected > 0 {
			deleted++
		}
	}
	if err := tx.Commit(); err != nil {
		return 0, err
	}
	return deleted, nil
}

func (s *Store) UpdateConversationTitle(topicID string, title string) error {
	trimmed := strings.TrimSpace(title)
	var titleArg any
	if trimmed != "" {
		titleArg = trimmed
	}
	res, err := s.sqlDB.Exec(`UPDATE conversations SET title = ? WHERE topic_id = ?`, titleArg, topicID)
	if err != nil {
		return err
	}
	affected, _ := res.RowsAffected()
	if affected == 0 {
		return ErrNotFound
	}
	return nil
}

func (s *Store) UpdateConversationSummary(topicID string, summary string) error {
	trimmed := strings.TrimSpace(summary)
	if trimmed == "" {
		res, err := s.sqlDB.Exec(
			`UPDATE conversations SET summary = NULL, summary_until_message_id = NULL WHERE topic_id = ?`,
			topicID,
		)
		if err != nil {
			return err
		}
		if affected, _ := res.RowsAffected(); affected == 0 {
			return ErrNotFound
		}
		return nil
	}
	var currentUntil sql.NullInt64
	err := s.sqlDB.QueryRow(`SELECT summary_until_message_id FROM conversations WHERE topic_id = ?`, topicID).Scan(&currentUntil)
	if errors.Is(err, sql.ErrNoRows) {
		return ErrNotFound
	}
	if err != nil {
		return err
	}
	var untilArg any
	if currentUntil.Valid {
		untilArg = currentUntil.Int64
	} else {
		var latestID sql.NullInt64
		_ = s.sqlDB.QueryRow(`SELECT MAX(id) FROM conversation_messages WHERE topic_id = ?`, topicID).Scan(&latestID)
		if latestID.Valid {
			untilArg = latestID.Int64
		}
	}
	_, err = s.sqlDB.Exec(
		`UPDATE conversations SET summary = ?, summary_until_message_id = ? WHERE topic_id = ?`,
		trimmed, untilArg, topicID,
	)
	return err
}

func (s *Store) UpdateConversationMessage(topicID string, messageID int64, content string) (ConversationMessage, error) {
	trimmed := strings.TrimSpace(content)
	res, err := s.sqlDB.Exec(
		`UPDATE conversation_messages SET content = ? WHERE id = ? AND topic_id = ?`,
		trimmed, messageID, topicID,
	)
	if err != nil {
		return ConversationMessage{}, err
	}
	if affected, _ := res.RowsAffected(); affected == 0 {
		return ConversationMessage{}, ErrNotFound
	}
	names, _ := s.resolveNames()
	var m ConversationMessage
	var msgID, senderID, senderName sql.NullString
	err = s.sqlDB.QueryRow(`
		SELECT id, message_id, role, sender_open_id, sender_name, content, created_at
		FROM conversation_messages
		WHERE id = ? AND topic_id = ?
	`, messageID, topicID).Scan(&m.ID, &msgID, &m.Role, &senderID, &senderName, &m.Content, &m.CreatedAt)
	if err != nil {
		return ConversationMessage{}, err
	}
	if msgID.Valid {
		v := msgID.String
		m.MessageID = &v
	}
	if senderID.Valid {
		v := senderID.String
		m.SenderOpenID = &v
	}
	if senderName.Valid && senderName.String != "" {
		v := senderName.String
		m.SenderName = &v
	} else if senderID.Valid {
		if n, ok := names[senderID.String]; ok {
			copyName := n
			m.SenderName = &copyName
		}
	}
	return m, nil
}

func (s *Store) DeleteConversationMessage(topicID string, messageID int64) error {
	tx, err := s.sqlDB.Begin()
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()

	res, err := tx.Exec(`DELETE FROM conversation_messages WHERE id = ? AND topic_id = ?`, messageID, topicID)
	if err != nil {
		return err
	}
	if affected, _ := res.RowsAffected(); affected == 0 {
		return ErrNotFound
	}

	// Keep summary_until_message_id consistent if the deleted message was the boundary.
	var untilID sql.NullInt64
	if err := tx.QueryRow(`SELECT summary_until_message_id FROM conversations WHERE topic_id = ?`, topicID).Scan(&untilID); err == nil && untilID.Valid && untilID.Int64 == messageID {
		var prevID sql.NullInt64
		_ = tx.QueryRow(`SELECT MAX(id) FROM conversation_messages WHERE topic_id = ? AND id < ?`, topicID, messageID).Scan(&prevID)
		if prevID.Valid {
			_, _ = tx.Exec(`UPDATE conversations SET summary_until_message_id = ? WHERE topic_id = ?`, prevID.Int64, topicID)
		} else {
			_, _ = tx.Exec(`UPDATE conversations SET summary_until_message_id = NULL WHERE topic_id = ?`, topicID)
		}
	}

	var latestCreated sql.NullInt64
	if err := tx.QueryRow(`SELECT MAX(created_at) FROM conversation_messages WHERE topic_id = ?`, topicID).Scan(&latestCreated); err == nil && latestCreated.Valid {
		_, _ = tx.Exec(`UPDATE conversations SET last_message_at = ? WHERE topic_id = ?`, latestCreated.Int64, topicID)
	}

	return tx.Commit()
}

func (s *Store) ListEscalations(statusFilter, q string) ([]EscalationItem, error) {
	names, err := s.resolveNames()
	if err != nil {
		return nil, err
	}
	var clauses []string
	var args []any
	if statusFilter == "open" || statusFilter == "resolved" {
		clauses = append(clauses, "status = ?")
		args = append(args, statusFilter)
	}
	if trimmed := strings.TrimSpace(q); trimmed != "" {
		like := "%" + trimmed + "%"
		clauses = append(clauses, "(question LIKE ? OR reason LIKE ? OR COALESCE(asker_name, '') LIKE ? OR asker_open_id LIKE ? OR COALESCE(resolution_note, '') LIKE ?)")
		args = append(args, like, like, like, like, like)
	}
	query := `
		SELECT id, topic_id, chat_id, chat_type, message_id, asker_open_id, asker_name,
		       question, reason, status, resolution_note, created_at, resolved_at
		FROM escalations
	`
	if len(clauses) > 0 {
		query += " WHERE " + strings.Join(clauses, " AND ")
	}
	query += " ORDER BY CASE WHEN status = 'open' THEN 0 ELSE 1 END, created_at DESC, id DESC LIMIT 200"

	rows, err := s.sqlDB.Query(query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := []EscalationItem{}
	for rows.Next() {
		var item EscalationItem
		var msgID, askerName, note sql.NullString
		var resolvedAt sql.NullInt64
		if err := rows.Scan(
			&item.ID, &item.TopicID, &item.ChatID, &item.ChatType, &msgID,
			&item.AskerOpenID, &askerName, &item.Question, &item.Reason,
			&item.Status, &note, &item.CreatedAt, &resolvedAt,
		); err != nil {
			return nil, err
		}
		if msgID.Valid {
			v := msgID.String
			item.MessageID = &v
		}
		if askerName.Valid && askerName.String != "" {
			v := askerName.String
			item.AskerName = &v
		} else if n, ok := names[item.AskerOpenID]; ok {
			copyName := n
			item.AskerName = &copyName
		}
		if note.Valid {
			v := note.String
			item.ResolutionNote = &v
		}
		if resolvedAt.Valid {
			v := resolvedAt.Int64
			item.ResolvedAt = &v
		}
		out = append(out, item)
	}
	return out, nil
}

func (s *Store) ResolveEscalation(id int64, note string, nowMs int64) error {
	trimmed := strings.TrimSpace(note)
	var noteArg any
	if trimmed != "" {
		noteArg = trimmed
	}
	res, err := s.sqlDB.Exec(
		`UPDATE escalations SET status = 'resolved', resolution_note = ?, resolved_at = ? WHERE id = ?`,
		noteArg, nowMs, id,
	)
	if err != nil {
		return err
	}
	affected, _ := res.RowsAffected()
	if affected == 0 {
		return ErrNotFound
	}
	return nil
}

func (s *Store) ReopenEscalation(id int64) error {
	res, err := s.sqlDB.Exec(
		`UPDATE escalations SET status = 'open', resolved_at = NULL WHERE id = ?`,
		id,
	)
	if err != nil {
		return err
	}
	affected, _ := res.RowsAffected()
	if affected == 0 {
		return ErrNotFound
	}
	return nil
}

func (s *Store) DeleteEscalation(id int64) error {
	res, err := s.sqlDB.Exec(`DELETE FROM escalations WHERE id = ?`, id)
	if err != nil {
		return err
	}
	affected, _ := res.RowsAffected()
	if affected == 0 {
		return ErrNotFound
	}
	return nil
}

func (s *Store) GetConversation(topicID string) (ConversationDetail, error) {
	names, err := s.resolveNames()
	if err != nil {
		return ConversationDetail{}, err
	}
	var detail ConversationDetail
	var lastExtracted, summaryUntil sql.NullInt64
	var title, summary sql.NullString
	err = s.sqlDB.QueryRow(`
		SELECT topic_id, chat_id, chat_type, title, created_at, last_message_at, last_extracted_at, summary, summary_until_message_id
		FROM conversations
		WHERE topic_id = ?
	`, topicID).Scan(
		&detail.TopicID, &detail.ChatID, &detail.ChatType, &title, &detail.CreatedAt, &detail.LastMessageAt,
		&lastExtracted, &summary, &summaryUntil,
	)
	if errors.Is(err, sql.ErrNoRows) {
		return ConversationDetail{}, ErrNotFound
	}
	if err != nil {
		return ConversationDetail{}, err
	}
	if title.Valid && strings.TrimSpace(title.String) != "" {
		v := strings.TrimSpace(title.String)
		detail.Title = &v
	}
	if lastExtracted.Valid {
		v := lastExtracted.Int64
		detail.LastExtractedAt = &v
	}
	if summary.Valid && summary.String != "" {
		v := summary.String
		detail.Summary = &v
	}
	if summaryUntil.Valid {
		v := summaryUntil.Int64
		detail.SummaryUntilMessageID = &v
	}

	rows, err := s.sqlDB.Query(`
		SELECT id, message_id, role, sender_open_id, sender_name, content, created_at
		FROM conversation_messages
		WHERE topic_id = ?
		ORDER BY id ASC
	`, topicID)
	if err != nil {
		return ConversationDetail{}, err
	}
	defer rows.Close()

	detail.Messages = []ConversationMessage{}
	for rows.Next() {
		var m ConversationMessage
		var msgID, senderID, senderName sql.NullString
		if err := rows.Scan(&m.ID, &msgID, &m.Role, &senderID, &senderName, &m.Content, &m.CreatedAt); err != nil {
			return ConversationDetail{}, err
		}
		if msgID.Valid {
			v := msgID.String
			m.MessageID = &v
		}
		if senderID.Valid {
			v := senderID.String
			m.SenderOpenID = &v
		}
		if senderName.Valid && senderName.String != "" {
			v := senderName.String
			m.SenderName = &v
		} else if senderID.Valid {
			if n, ok := names[senderID.String]; ok {
				copyName := n
				m.SenderName = &copyName
			}
		}
		detail.Messages = append(detail.Messages, m)
	}
	return detail, nil
}
