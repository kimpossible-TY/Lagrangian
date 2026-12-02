import { readerLink } from "../ui/reader-links.js";

export function isEditableTarget(target) {
  if (!target || typeof target.closest !== "function") return false;
  return Boolean(
    target.closest("input, textarea, select, [contenteditable='true'], dialog[open]"),
  );
}

export function pickDocumentVariants(doc) {
  const variants = Array.isArray(doc?.variants) ? doc.variants : [];
  const safe = variants
    .map((v) => ({ kind: v.kind, url: readerLink(v.url) }))
    .filter((v) => Boolean(v.url));
  const htmlVariant = safe.find((v) => v.kind === "html") || null;
  const pdfVariant = safe.find((v) => v.kind === "paged" || v.kind === "pdf") || null;
  const preferred = doc?.defaultViewer === "pdf" ? "pdf" : "html";
  const primary =
    preferred === "pdf"
      ? pdfVariant || htmlVariant || safe[0] || null
      : htmlVariant || pdfVariant || safe[0] || null;
  return { primary, htmlVariant, pdfVariant };
}
