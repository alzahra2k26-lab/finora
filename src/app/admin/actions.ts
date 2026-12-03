"use server";

import { randomUUID } from "node:crypto";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { checkPassword, createSession, destroySession, requireAdmin } from "@/lib/auth";
import { docTypes } from "@/lib/config";
import { insertDoc, updateStatus } from "@/lib/documents";
import { fmtDate, UUID_RE } from "@/lib/format";
import { publicUrlProblem, qrOnlyPlaceholderHash, QR_ONLY_REF, verifyLinkFor } from "@/lib/qr";
import { sha256Hex, stampPdf, type StampPages } from "@/lib/stamp";
import { deleteUpload, directUploadEnabled, maxStoredBytes, presignUpload, readUpload, savePdf, UPLOAD_KEY_RE } from "@/lib/storage";

export type FormState = { error?: string } | undefined;

// Upload through the server (no R2): Vercel rejects request bodies over ~4.5 MB, so 4.4 MB is the most it can allow
const MAX_BYTES = 4_400_000;
// Upload straight to R2: never passes through Vercel, so it is limited only by memory and time while stamping
const MAX_DIRECT_BYTES = 25_000_000;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const str = (f: FormData, k: string, max = 200) => String(f.get(k) ?? "").trim().slice(0, max);
const optDate = (v: string) => (v && DATE_RE.test(v) ? v : null);

export async function login(_: FormState, form: FormData): Promise<FormState> {
  // small fixed delay slows down password guessing
  await new Promise((r) => setTimeout(r, 400));
  if (!checkPassword(String(form.get("password") ?? ""))) return { error: "Wrong password." };
  await createSession();
  redirect("/admin");
}

export async function logout() {
  await destroySession();
  redirect("/admin/login");
}

export type UploadTarget = { direct: false } | { direct: true; url: string; key: string };

/** Gives the form a short-lived URL to upload the PDF straight to R2, or says to send it with the form instead. */
export async function prepareUpload(): Promise<UploadTarget> {
  await requireAdmin();
  if (!directUploadEnabled()) return { direct: false };
  const key = `uploads/${randomUUID()}.pdf`;
  const url = await presignUpload(key);
  return url ? { direct: true, url, key } : { direct: false };
}

export async function createDocument(_: FormState, form: FormData): Promise<FormState> {
  await requireAdmin();

  // "qr" = no PDF upload: record the details and give the admin a QR code to place on the document manually
  const qrOnly = str(form, "mode") === "qr";

  // either the PDF came with the form (file) or the browser already put it in R2 (uploadKey)
  const file = form.get("file");
  const uploadKey = str(form, "uploadKey", 100);
  if (!qrOnly) {
    if (uploadKey) {
      if (!UPLOAD_KEY_RE.test(uploadKey)) return { error: "Upload again." };
    } else {
      if (!(file instanceof File) || file.size === 0) return { error: "Choose a PDF file." };
      if (file.size > MAX_BYTES) return { error: "PDF must be 4.4 MB or smaller." };
    }
  }

  const companyName = str(form, "companyName");
  const docType = str(form, "docType");
  const issuedOn = str(form, "issuedOn");
  if (!companyName) return { error: "Company name is required." };
  if (!docTypes.includes(docType as (typeof docTypes)[number])) return { error: "Pick a document type." };
  if (!DATE_RE.test(issuedOn)) return { error: "Issue date is required." };
  const auditDate = optDate(str(form, "auditDate"));
  const fyEnd = optDate(str(form, "fyEnd"));
  const pagesRaw = str(form, "pages");
  const pages: StampPages = pagesRaw === "first" || pagesRaw === "last" ? pagesRaw : "all";

  const problem = publicUrlProblem();
  if (problem) return { error: problem };

  const id = randomUUID();
  let sha256: string;
  let originalSha256: string | null = null;
  let fileRef: string;
  let fileName: string | null = null;

  if (qrOnly) {
    sha256 = qrOnlyPlaceholderHash(id);
    fileRef = QR_ONLY_REF;
  } else {
    let original: Uint8Array;
    if (uploadKey) {
      try {
        original = await readUpload(uploadKey, MAX_DIRECT_BYTES);
      } catch (e) {
        const m = e instanceof Error ? e.message : "";
        if (m === "TOO_LARGE") return { error: "PDF must be 25 MB or smaller." };
        if (m.startsWith("The uploaded file")) return { error: m };
        console.error("createDocument: reading the uploaded PDF failed", e);
        return { error: "Could not read the uploaded file. Please upload it again." };
      }
      await deleteUpload(uploadKey); // the original is in memory now; the temporary copy is no longer needed
      fileName = str(form, "fileName") || null;
    } else {
      const upload = file as File;
      original = new Uint8Array(await upload.arrayBuffer());
      fileName = upload.name.slice(0, 200);
    }
    if (new TextDecoder().decode(original.slice(0, 5)) !== "%PDF-") return { error: "That file is not a PDF." };

    let stamped: Uint8Array;
    try {
      stamped = await stampPdf(original, {
        verifyLink: verifyLinkFor(id),
        id,
        pages,
        auditDate: auditDate ? fmtDate(auditDate) : null,
        fyEnd: fyEnd ? fmtDate(fyEnd) : null,
        issuedOn: fmtDate(issuedOn),
      });
    } catch {
      return { error: "Could not read this PDF. It may be password-protected or damaged." };
    }
    if (stamped.length > maxStoredBytes()) {
      const mb = (stamped.length / (1024 * 1024)).toFixed(2);
      return { error: `After stamping, this PDF is ${mb} MB, over the 5 MB storage limit. Compress it and upload again.` };
    }
    sha256 = sha256Hex(stamped);
    originalSha256 = sha256Hex(original);
    try {
      fileRef = await savePdf(id, stamped);
    } catch (e) {
      console.error("createDocument: saving the PDF failed", e);
      // short, secret-free reason (for example "R2 upload failed: 403 AccessDenied") so a storage problem can be diagnosed
      const reason = e instanceof Error ? e.message.replace(/s+/g, " ").slice(0, 120) : "";
      return { error: `Could not save the stamped PDF${reason ? ` (${reason})` : ""}. Nothing was issued. Please try again.` };
    }
  }

  try {
    await insertDoc({
      id,
      companyName,
      registrationNo: str(form, "registrationNo", 80) || null,
      docType,
      auditDate,
      fyEnd,
      issuedOn,
      sha256,
      originalSha256,
      status: "valid",
      revokedReason: null,
      fileRef,
      fileName,
      createdAt: Date.now(),
    });
  } catch (e) {
    console.error("createDocument: saving the record failed", e);
    return { error: "Could not record the document. Nothing was issued. Please try again." };
  }

  revalidatePath("/admin");
  redirect(`/admin/doc/${id}?created=1`);
}

export async function setStatus(form: FormData) {
  await requireAdmin();
  const id = String(form.get("id") ?? "");
  if (!UUID_RE.test(id)) return;
  const revoke = form.get("action") === "revoke";
  await updateStatus(id, revoke ? "revoked" : "valid", revoke ? str(form, "reason", 300) || null : null);
  revalidatePath(`/admin/doc/${id}`);
  revalidatePath("/admin");
}
