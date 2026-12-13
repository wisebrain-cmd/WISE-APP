"use strict";

const crypto = require("node:crypto");
const { DeleteObjectCommand, PutObjectCommand, S3Client } = require("@aws-sdk/client-s3");
const sharp = require("sharp");

const MAX_UPLOAD_BYTES = 8 * 1024 * 1024;
const MAX_IMAGE_PIXELS = 40_000_000;

function createGalleryStorage(env = process.env) {
  const configured = ["GALLERY_S3_BUCKET", "GALLERY_S3_REGION", "GALLERY_S3_ENDPOINT", "GALLERY_S3_PUBLIC_URL"]
    .some(name => Boolean(env[name]));
  const accessKeyId = env.GALLERY_S3_ACCESS_KEY_ID || "";
  const secretAccessKey = env.GALLERY_S3_SECRET_ACCESS_KEY || "";
  if (Boolean(accessKeyId) !== Boolean(secretAccessKey)) {
    throw new Error("Configure both GALLERY_S3_ACCESS_KEY_ID and GALLERY_S3_SECRET_ACCESS_KEY.");
  }
  if (!configured && !accessKeyId) {
    return { available: false, prepare: prepareImage, upload: unavailable, delete: unavailable };
  }
  if (!env.GALLERY_S3_BUCKET || !env.GALLERY_S3_REGION || !env.GALLERY_S3_PUBLIC_URL) {
    throw new Error("Configure GALLERY_S3_BUCKET, GALLERY_S3_REGION, and GALLERY_S3_PUBLIC_URL together.");
  }

  const publicBase = new URL(env.GALLERY_S3_PUBLIC_URL);
  if (publicBase.protocol !== "https:" || publicBase.username || publicBase.password || publicBase.search || publicBase.hash) {
    throw new Error("GALLERY_S3_PUBLIC_URL must be an HTTPS URL without credentials, query, or fragment.");
  }
  let endpoint;
  if (env.GALLERY_S3_ENDPOINT) {
    endpoint = new URL(env.GALLERY_S3_ENDPOINT);
    if (endpoint.protocol !== "https:" || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
      throw new Error("GALLERY_S3_ENDPOINT must be an HTTPS URL without credentials, query, or fragment.");
    }
  }
  const client = new S3Client({
    region: env.GALLERY_S3_REGION,
    ...(endpoint ? { endpoint: endpoint.href, forcePathStyle: true } : {}),
    ...(accessKeyId ? { credentials: { accessKeyId, secretAccessKey } } : {})
  });
  const publicUrl = key => `${publicBase.href.replace(/\/+$/, "")}/${key.split("/").map(encodeURIComponent).join("/")}`;

  return {
    available: true,
    publicOrigin: publicBase.origin,
    prepare: prepareImage,
    async upload(key, buffer) {
      await client.send(new PutObjectCommand({
        Bucket: env.GALLERY_S3_BUCKET,
        Key: key,
        Body: buffer,
        ContentType: "image/webp",
        CacheControl: "public, max-age=31536000, immutable"
      }));
      return publicUrl(key);
    },
    async delete(key) {
      await client.send(new DeleteObjectCommand({ Bucket: env.GALLERY_S3_BUCKET, Key: key }));
    }
  };
}

async function prepareImage(buffer, mimetype) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0 || buffer.length > MAX_UPLOAD_BYTES) {
    throw new Error("Choose an image under 8 MB.");
  }
  if (!["image/jpeg", "image/png", "image/webp"].includes(mimetype)) {
    throw new Error("Only JPEG, PNG, and WebP images are supported.");
  }

  let metadata;
  try {
    metadata = await sharp(buffer, { limitInputPixels: MAX_IMAGE_PIXELS, failOn: "error" }).metadata();
  } catch {
    throw new Error("The uploaded file is not a valid supported image.");
  }
  if (!["jpeg", "png", "webp"].includes(metadata.format)
    || !metadata.width || !metadata.height || metadata.width * metadata.height > MAX_IMAGE_PIXELS
    || (metadata.pages || 1) > 1) {
    throw new Error("Use a still JPEG, PNG, or WebP image smaller than 40 megapixels.");
  }
  const master = await sharp(buffer, { limitInputPixels: MAX_IMAGE_PIXELS })
    .rotate().resize(2400, 2400, { fit: "inside", withoutEnlargement: true })
    .webp({ quality: 84, effort: 5 }).toBuffer({ resolveWithObject: true });
  const thumbnail = await sharp(master.data)
    .resize(720, 720, { fit: "inside", withoutEnlargement: true })
    .webp({ quality: 78, effort: 4 }).toBuffer();
  return {
    master: master.data,
    thumbnail,
    width: master.info.width,
    height: master.info.height,
    hash: crypto.createHash("sha256").update(master.data).digest("hex")
  };
}

async function unavailable() {
  throw new Error("Gallery image storage is not configured. Set the server-side S3-compatible storage settings.");
}

module.exports = { createGalleryStorage, MAX_UPLOAD_BYTES, MAX_IMAGE_PIXELS, prepareImage };
