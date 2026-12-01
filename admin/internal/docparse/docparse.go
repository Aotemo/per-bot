package docparse

import (
	"bytes"
	"compress/zlib"
	"errors"
	"io"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
)

const MaxIndexableTextBytes = 512 * 1024

var supportedExtensions = map[string]struct{}{
	".md": {}, ".mdx": {}, ".markdown": {},
	".txt": {}, ".log": {}, ".csv": {}, ".json": {}, ".yaml": {}, ".yml": {},
	".toml": {}, ".ini": {}, ".xml": {}, ".html": {}, ".css": {},
	".ts": {}, ".tsx": {}, ".js": {}, ".jsx": {}, ".mjs": {}, ".cjs": {},
	".py": {}, ".go": {}, ".rs": {}, ".java": {}, ".kt": {},
	".c": {}, ".h": {}, ".cpp": {}, ".hpp": {}, ".cs": {},
	".rb": {}, ".php": {}, ".sh": {}, ".bash": {}, ".zsh": {},
	".sql": {}, ".swift": {}, ".scala": {}, ".vue": {}, ".svelte": {},
	".pdf": {},
}

var (
	pdfStreamRe = regexp.MustCompile(`(?s)stream\r?\n(.*?)\r?\nendstream`)
	pdfTjRe     = regexp.MustCompile(`\(([^()]*)\)\s*Tj`)
	pdfEscapeRe = regexp.MustCompile(`\\([()\\])`)
)

func IsSupportedFileName(fileName string) bool {
	ext := strings.ToLower(filepath.Ext(fileName))
	_, ok := supportedExtensions[ext]
	return ok
}

// ExtractDocumentText mirrors src/knowledge/documents.ts for uploaded Owner Documents.
func ExtractDocumentText(fileName string, data []byte) string {
	if strings.ToLower(filepath.Ext(fileName)) == ".pdf" {
		return extractPDFText(data)
	}
	return string(data)
}

// ValidateExtractedText mirrors isIndexableTextContent in src/knowledge/documents.ts.
func ValidateExtractedText(content string) error {
	if strings.TrimSpace(content) == "" {
		return errors.New("文档无可索引的文本内容（若为纯图片扫描版 PDF，请先 OCR 转换）")
	}
	if len(content) > MaxIndexableTextBytes {
		return errors.New("提取后的文档文本超过 512KB 上限，请拆分后上传")
	}
	if strings.ContainsRune(content, '\x00') {
		return errors.New("检测到二进制内容，无法作为文本文档索引")
	}
	lines := strings.Split(content, "\n")
	avgLineLen := float64(len(content)) / float64(max(1, len(lines)))
	if len(content) > 4000 && avgLineLen > 600 {
		return errors.New("文档疑似压缩/单行混淆内容，跳过索引")
	}
	return nil
}

func extractPDFText(data []byte) string {
	if !bytes.HasPrefix(data, []byte("%PDF-")) {
		return string(data)
	}
	// Prefer poppler's pdftotext when available (handles CJK CIDFont / ToUnicode cleanly).
	if pdfBin, err := exec.LookPath("pdftotext"); err == nil {
		cmd := exec.Command(pdfBin, "-layout", "-", "-")
		cmd.Stdin = bytes.NewReader(data)
		if out, err := cmd.Output(); err == nil {
			if trimmed := strings.TrimSpace(string(out)); trimmed != "" {
				return trimmed
			}
		}
	}
	var fragments []string
	matches := pdfStreamRe.FindAllSubmatch(data, -1)
	for _, match := range matches {
		if len(match) < 2 {
			continue
		}
		streamBytes := match[1]
		decoded := streamBytes
		if zr, err := zlib.NewReader(bytes.NewReader(streamBytes)); err == nil {
			if out, err := io.ReadAll(zr); err == nil {
				decoded = out
			}
			_ = zr.Close()
		}
		extractTextOperators(string(decoded), &fragments)
	}
	if len(fragments) == 0 {
		extractTextOperators(string(data), &fragments)
	}
	if len(fragments) == 0 {
		return string(data)
	}
	return strings.Join(fragments, "\n")
}

func extractTextOperators(source string, out *[]string) {
	for _, match := range pdfTjRe.FindAllStringSubmatch(source, -1) {
		if len(match) < 2 {
			continue
		}
		value := strings.TrimSpace(pdfEscapeRe.ReplaceAllString(match[1], "$1"))
		if value != "" {
			*out = append(*out, value)
		}
	}
}
