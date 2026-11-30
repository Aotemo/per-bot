package main

import (
	"context"
	"flag"
	"fmt"
	"io/fs"
	"log"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/Aotemo/per-bot/admin/internal/auth"
	"github.com/Aotemo/per-bot/admin/internal/configstore"
	"github.com/Aotemo/per-bot/admin/internal/db"
	"github.com/Aotemo/per-bot/admin/internal/nodeclient"
	"github.com/Aotemo/per-bot/admin/internal/server"
)

func main() {
	var (
		configFlag = flag.String("config", "", "Path to config.yaml (defaults to CONFIG_PATH or ./config.yaml)")
		envFlag    = flag.String("env", "", "Path to .env file (defaults to ENV_PATH or ./.env)")
		staticDir  = flag.String("static-dir", "", "Optional directory to serve frontend assets instead of embedded build")
	)
	flag.Parse()

	envPath := firstNonEmpty(*envFlag, os.Getenv("ENV_PATH"), ".env")
	envFile, err := configstore.ReadEnvFile(envPath)
	if err != nil {
		log.Fatalf("failed to read %s: %v", envPath, err)
	}
	getEnv := func(key, fallback string) string {
		if v := strings.TrimSpace(os.Getenv(key)); v != "" {
			return v
		}
		if v := strings.TrimSpace(envFile[key]); v != "" {
			return v
		}
		return fallback
	}

	configPath := firstNonEmpty(*configFlag, getEnv("CONFIG_PATH", "config.yaml"))
	host := getEnv("ADMIN_HOST", "127.0.0.1")
	portStr := getEnv("ADMIN_PORT", "3800")
	token := getEnv("ADMIN_TOKEN", "")
	internalPortStr := getEnv("BOT_INTERNAL_PORT", "3801")
	internalSecret := getEnv("INTERNAL_API_SECRET", "")

	if err := auth.ValidateBindAddress(host, token); err != nil {
		log.Fatal(err)
	}

	port, err := strconv.Atoi(portStr)
	if err != nil || port <= 0 || port > 65535 {
		log.Fatalf("invalid ADMIN_PORT: %q", portStr)
	}
	internalPort, err := strconv.Atoi(internalPortStr)
	if err != nil || internalPort < 0 || internalPort > 65535 {
		log.Fatalf("invalid BOT_INTERNAL_PORT: %q", internalPortStr)
	}

	cfgStore := configstore.NewStore(configPath, envPath)
	yamlCfg, _, _, err := cfgStore.Load()
	if err != nil {
		log.Fatalf("failed to load %s: %v", configPath, err)
	}

	dbPath := yamlCfg.DatabasePath
	if !filepath.IsAbs(dbPath) {
		dbPath = filepath.Join(filepath.Dir(configPath), dbPath)
	}

	dbStore, err := db.Open(dbPath)
	if err != nil {
		log.Fatalf("failed to open SQLite database %s: %v", dbPath, err)
	}
	defer func() { _ = dbStore.Close() }()

	authMgr, err := auth.NewManager(token)
	if err != nil {
		log.Fatalf("failed to initialize auth manager: %v", err)
	}

	var staticFS fs.FS
	if strings.TrimSpace(*staticDir) != "" {
		staticFS = os.DirFS(*staticDir)
	} else {
		staticFS, err = server.EmbeddedStaticFS()
		if err != nil {
			log.Fatalf("failed to load embedded frontend assets: %v", err)
		}
	}

	handler := server.New(server.Dependencies{
		Auth:        authMgr,
		ConfigStore: cfgStore,
		DB:          dbStore,
		Node:        nodeclient.New(internalPort, internalSecret),
		StaticFS:    staticFS,
	})

	addr := fmt.Sprintf("%s:%d", host, port)
	httpServer := &http.Server{
		Addr:              addr,
		Handler:           handler,
		ReadHeaderTimeout: 10 * time.Second,
	}

	go func() {
		mode := "no auth (localhost only)"
		if authMgr.Required() {
			mode = "ADMIN_TOKEN auth enabled"
		}
		log.Printf("per_bot admin listening on http://%s (%s)", addr, mode)
		if err := httpServer.ListenAndServe(); err != nil && err != http.ErrServerClosed {
			log.Fatalf("http server error: %v", err)
		}
	}()

	sigCh := make(chan os.Signal, 1)
	signal.Notify(sigCh, syscall.SIGINT, syscall.SIGTERM)
	<-sigCh

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_ = httpServer.Shutdown(ctx)
}

func firstNonEmpty(values ...string) string {
	for _, v := range values {
		if trimmed := strings.TrimSpace(v); trimmed != "" {
			return trimmed
		}
	}
	return ""
}
