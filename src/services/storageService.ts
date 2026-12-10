// ============================================================================
// JM MAKER SPORTSWEAR — SUPABASE STORAGE IMAGE UPLOAD & VALIDATION SERVICE
// Centralizes image format/size validation, client-side compression, binary
// upload/replace/remove against Supabase Storage, and persistent image
// references that remain accessible after page refreshes and re-logins.
// ============================================================================

import { isSupabaseConfigured, supabase } from "../lib/supabaseClient";
import { compressImageFile } from "../utils/imageCompressor";
import { logWarn } from "../utils/logger";

export const MEDIA_BUCKET_ID = "jm-store-media";
export const PRIVATE_PROOFS_BUCKET_ID = "jm-store-proofs";
export const MAX_IMAGE_UPLOAD_BYTES = 5 * 1024 * 1024; // 5 MB
const PRIVATE_PROOF_REFERENCE_PREFIX = `supabase-storage://${PRIVATE_PROOFS_BUCKET_ID}/`;
const privateProofUrlCache = new Map<string, { url: string; expiresAt: number }>();

const ALLOWED_IMAGE_MIMES = new Set([
  "image/jpeg",
  "image/jpg",
  "image/png",
  "image/webp",
]);

export type StorageMediaFolder = "products" | "templates" | "avatars" | "proofs";

export interface ImageValidationResult {
  valid: boolean;
  error?: string;
}

/** Validates image MIME type / extension (JPG, PNG, WEBP) and 5 MB max file size. */
export function validateImageUploadFile(file?: File | null): ImageValidationResult {
  if (!file) {
    return { valid: false, error: "Please select an image file to upload." };
  }
  const mime = (file.type || "").toLowerCase();
  const extMatch = /\.(jpe?g|png|webp)$/i.test(file.name || "");
  if (!ALLOWED_IMAGE_MIMES.has(mime) && !extMatch) {
    return {
      valid: false,
      error: "Unsupported image format. Please choose a JPG, PNG, or WEBP file.",
    };
  }
  if (file.size <= 0) {
    return { valid: false, error: "Selected image file is empty." };
  }
  if (file.size > MAX_IMAGE_UPLOAD_BYTES) {
    const sizeMb = (file.size / (1024 * 1024)).toFixed(1);
    return {
      valid: false,
      error: `Image is too large (${sizeMb} MB). Maximum allowed file size is 5 MB.`,
    };
  }
  return { valid: true };
}

function dataUrlToBlob(dataUrl: string): { blob: Blob; ext: string } {
  const [meta, b64] = dataUrl.split(",");
  const mimeMatch = meta?.match(/data:([^;]+);base64/i);
  const contentType = mimeMatch?.[1] || "image/jpeg";
  const binStr = atob(b64 || "");
  const bytes = new Uint8Array(binStr.length);
  for (let i = 0; i < binStr.length; i += 1) {
    bytes[i] = binStr.charCodeAt(i);
  }
  const ext = contentType.includes("png")
    ? "png"
    : contentType.includes("webp")
    ? "webp"
    : "jpg";
  return { blob: new Blob([bytes], { type: contentType }), ext };
}

/** Extracts the internal object path inside `jm-store-media` from a public storage URL. */
export function extractStorageObjectPath(url?: string | null): string | null {
  if (!url || typeof url !== "string") return null;
  const marker = `/storage/v1/object/public/${MEDIA_BUCKET_ID}/`;
  const idx = url.indexOf(marker);
  if (idx === -1) return null;
  const rawPath = url.slice(idx + marker.length).split("?")[0];
  return rawPath ? decodeURIComponent(rawPath) : null;
}

export function isPrivateProofStorageReference(value?: string | null): boolean {
  return Boolean(
    value?.startsWith(PRIVATE_PROOF_REFERENCE_PREFIX) &&
      /^proofs\/[A-Za-z0-9_-]+\.(?:jpg|png|webp)$/i.test(
        value.slice(PRIVATE_PROOF_REFERENCE_PREFIX.length)
      )
  );
}

/** Resolves a durable private proof reference to a short-lived display URL. */
export async function resolveStoredImageUrl(value: string): Promise<string> {
  if (!isPrivateProofStorageReference(value)) return value;
  const storageClient = supabase;
  if (!storageClient) {
    throw new Error("Supabase Storage is not configured for private proof images.");
  }

  const cached = privateProofUrlCache.get(value);
  if (cached && cached.expiresAt > Date.now()) return cached.url;

  const objectPath = value.slice(PRIVATE_PROOF_REFERENCE_PREFIX.length);
  const { data, error } = await storageClient.storage
    .from(PRIVATE_PROOFS_BUCKET_ID)
    .createSignedUrl(objectPath, 3600);
  if (error) {
    throw new Error(`Unable to open private payment proof: ${error.message}`);
  }

  privateProofUrlCache.set(value, {
    url: data.signedUrl,
    expiresAt: Date.now() + 55 * 60 * 1000,
  });
  return data.signedUrl;
}

/** Best-effort deletion of a replaced or removed image in `jm-store-media`. */
export async function removeImageFromSupabaseStorage(
  url?: string | null
): Promise<void> {
  const objectPath = extractStorageObjectPath(url);
  if (!objectPath || !isSupabaseConfigured()) return;
  const storageClient = supabase;
  if (!storageClient) return;
  try {
    const { error } = await storageClient.storage
      .from(MEDIA_BUCKET_ID)
      .remove([objectPath]);
    if (error) {
      logWarn("StorageService", "Could not remove replaced storage object.", error);
    }
  } catch (err) {
    logWarn("StorageService", "Storage cleanup skipped.", err);
  }
}

export interface UploadStorageImageOptions {
  file: File;
  folder: StorageMediaFolder;
  maxDimension?: number;
  quality?: number;
}

export interface UploadStorageImageResult {
  success: boolean;
  url?: string;
  previewUrl?: string;
  fileName?: string;
  persistedInStorage?: boolean;
  error?: string;
}

/**
 * Validates and uploads an image to Supabase Storage. Payment proofs use a
 * private bucket and return a durable reference plus an inline preview.
 */
export async function uploadImageToSupabaseStorage(
  options: UploadStorageImageOptions
): Promise<UploadStorageImageResult> {
  const check = validateImageUploadFile(options.file);
  if (!check.valid) {
    return { success: false, error: check.error };
  }

  let compressedDataUrl: string;
  try {
    compressedDataUrl = await compressImageFile(
      options.file,
      options.maxDimension ?? 840,
      options.quality ?? 0.84
    );
  } catch {
    return {
      success: false,
      error: "Unable to read or process the selected image. Try another JPG, PNG, or WEBP.",
    };
  }

  if (!isSupabaseConfigured()) {
    return {
      success: true,
      url: compressedDataUrl,
      previewUrl: compressedDataUrl,
      fileName: options.file.name,
      persistedInStorage: false,
    };
  }

  const storageClient = supabase;
  if (!storageClient) {
    return {
      success: false,
      fileName: options.file.name,
      persistedInStorage: false,
      error: "Supabase Storage is not configured. Please contact the owner.",
    };
  }

  try {
    const { blob, ext } = dataUrlToBlob(compressedDataUrl);
    const rand = Math.random().toString(36).slice(2, 10);
    const safeStem = (options.file.name || "image")
      .replace(/\.[^.]+$/, "")
      .toLowerCase()
      .replace(/[^a-z0-9_-]/g, "-")
      .replace(/-+/g, "-")
      .replace(/^-|-$/g, "")
      .slice(0, 28);
    const objectPath = `${options.folder}/${Date.now()}-${rand}-${safeStem || "img"}.${ext}`;
    const bucketId =
      options.folder === "proofs" ? PRIVATE_PROOFS_BUCKET_ID : MEDIA_BUCKET_ID;

    const { error: uploadErr } = await storageClient.storage
      .from(bucketId)
      .upload(objectPath, blob, {
        contentType: blob.type,
        cacheControl: "31536000",
        upsert: false,
      });

    if (uploadErr) {
      logWarn(
        "StorageService",
        "Supabase Storage upload failed.",
        uploadErr
      );
      return {
        success: false,
        fileName: options.file.name,
        persistedInStorage: false,
        error: "Image upload failed. Please try again or contact the owner.",
      };
    }

    const url =
      options.folder === "proofs"
        ? `${PRIVATE_PROOF_REFERENCE_PREFIX}${objectPath}`
        : storageClient.storage.from(MEDIA_BUCKET_ID).getPublicUrl(objectPath).data
            .publicUrl;

    return {
      success: true,
      url,
      previewUrl:
        options.folder === "proofs" ? compressedDataUrl : url,
      fileName: options.file.name,
      persistedInStorage: true,
    };
  } catch (err) {
    logWarn("StorageService", "Unexpected storage error.", err);
    return {
      success: false,
      fileName: options.file.name,
      persistedInStorage: false,
      error: "Image upload failed unexpectedly. Please try again.",
    };
  }
}
