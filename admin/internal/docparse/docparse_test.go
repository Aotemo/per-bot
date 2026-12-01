package docparse

import (
	"strings"
	"testing"
)

func TestIsSupportedFileName(t *testing.T) {
	if !IsSupportedFileName("README.md") || !IsSupportedFileName("spec.PDF") || !IsSupportedFileName("main.go") {
		t.Fatal("expected markdown, pdf, and go files to be supported")
	}
	if IsSupportedFileName("photo.png") || IsSupportedFileName("archive.zip") {
		t.Fatal("expected binary image/archive extensions to be rejected")
	}
}

func TestValidateExtractedText(t *testing.T) {
	if err := ValidateExtractedText("Hello world\nSecond line"); err != nil {
		t.Fatalf("expected valid text to pass, got %v", err)
	}
	if err := ValidateExtractedText("   \n\t  "); err == nil {
		t.Fatal("expected blank text to fail")
	}
	if err := ValidateExtractedText("abc\x00def"); err == nil {
		t.Fatal("expected NUL binary text to fail")
	}
	if err := ValidateExtractedText(strings.Repeat("a", MaxIndexableTextBytes+1)); err == nil {
		t.Fatal("expected oversized text to fail")
	}
	if err := ValidateExtractedText(strings.Repeat("x", 5000)); err == nil {
		t.Fatal("expected single-line minified text to fail")
	}
}

func TestExtractDocumentTextSyntheticPDF(t *testing.T) {
	pdf := "%PDF-1.4\n1 0 obj\n<< /Length 25 >>\nstream\nBT (Hello PDF World) Tj ET\nendstream\nendobj\n"
	got := ExtractDocumentText("sample.pdf", []byte(pdf))
	if !strings.Contains(got, "Hello PDF World") {
		t.Fatalf("expected extracted PDF text to contain 'Hello PDF World', got %q", got)
	}
}
