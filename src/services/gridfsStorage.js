import mongoose from 'mongoose';
import { Readable } from 'stream';
import { env } from '../config/env.js';
import {
  cloudinaryAssetFields,
  destroyCloudinaryAsset,
  uploadBuffer as uploadBufferToCloudinary
} from './cloudinaryService.js';
import {
  buildContentDisposition,
  gridfsAssetFields,
  isAllowedUploadFile
} from '../utils/uploadHelpers.js';

export { buildContentDisposition, gridfsAssetFields, isAllowedUploadFile };

const BUCKET_NAME = 'hrm_files';

function getBucket() {
  const db = mongoose.connection?.db;
  if (!db) {
    const err = new Error('Kết nối MongoDB Atlas chưa sẵn sàng để lưu tệp.');
    err.status = 503;
    throw err;
  }
  return new mongoose.mongo.GridFSBucket(db, { bucketName: BUCKET_NAME });
}

export function selectStorageProvider() {
  return env.cloudinaryConfigured ? 'cloudinary' : 'gridfs';
}

export function uploadToGridFs(buffer, { filename = 'file', contentType = 'application/octet-stream', metadata = {} } = {}) {
  if (!buffer?.length) {
    const err = new Error('Tệp tải lên không có dữ liệu.');
    err.status = 400;
    throw err;
  }
  const bucket = getBucket();
  return new Promise((resolve, reject) => {
    const uploadStream = bucket.openUploadStream(String(filename || 'file'), {
      contentType,
      metadata
    });
    uploadStream.on('error', err => reject(err));
    uploadStream.on('finish', () => {
      resolve({
        gridfs_file_id: uploadStream.id.toString(),
        filename: String(filename || 'file'),
        length: buffer.length,
        contentType
      });
    });
    Readable.from(buffer).pipe(uploadStream);
  });
}

export function streamGridFsFile(res, { fileId, mimeType, originalName, attachment = false } = {}) {
  if (!fileId || !mongoose.Types.ObjectId.isValid(String(fileId))) {
    return res.status(404).json({ message: 'Không tìm thấy tệp trên MongoDB.' });
  }
  const bucket = getBucket();
  const stream = bucket.openDownloadStream(new mongoose.Types.ObjectId(String(fileId)));
  let started = false;
  stream.on('file', () => {
    started = true;
    res.setHeader('Content-Type', mimeType || 'application/octet-stream');
    res.setHeader('Content-Disposition', buildContentDisposition({ originalName, attachment }));
  });
  stream.on('error', err => {
    if (!started && !res.headersSent) {
      return res.status(404).json({ message: 'Không tìm thấy nội dung tệp trên MongoDB.' });
    }
    if (!res.writableEnded) res.destroy(err);
  });
  res.on('close', () => {
    if (!stream.destroyed) stream.destroy();
  });
  return stream.pipe(res);
}

export async function deleteGridFsFile(fileId) {
  if (!fileId || !mongoose.Types.ObjectId.isValid(String(fileId))) return;
  try {
    const bucket = getBucket();
    await bucket.delete(new mongoose.Types.ObjectId(String(fileId)));
  } catch (error) {
    if (!/FileNotFound/i.test(String(error?.message || ''))) {
      console.warn('Không thể xóa tệp GridFS:', error?.message || error);
    }
  }
}

/**
 * Upload file binary to Cloudinary when configured, otherwise persist cleanly in MongoDB Atlas GridFS.
 */
export async function uploadBufferToStorage(buffer, options = {}) {
  if (selectStorageProvider() === 'cloudinary') {
    const result = await uploadBufferToCloudinary(buffer, options);
    return {
      provider: 'cloudinary',
      result,
      fields: cloudinaryAssetFields(result, { deliveryType: options.deliveryType || 'upload' })
    };
  }
  const grid = await uploadToGridFs(buffer, {
    filename: options.originalName || options.publicId || 'file',
    contentType: options.mimeType || 'application/octet-stream',
    metadata: {
      folder: options.folder || '',
      context: options.context || ''
    }
  });
  return {
    provider: 'gridfs',
    result: grid,
    fields: gridfsAssetFields(grid)
  };
}

export async function deleteStoredAsset(file = {}) {
  if (!file) return;
  if (file.storage_provider === 'cloudinary' && file.cloudinary_public_id) {
    await destroyCloudinaryAsset({
      publicId: file.cloudinary_public_id,
      resourceType: file.cloudinary_resource_type || 'image',
      deliveryType: file.cloudinary_delivery_type || 'authenticated'
    });
  } else if (file.storage_provider === 'gridfs' && file.gridfs_file_id) {
    await deleteGridFsFile(file.gridfs_file_id);
  }
}
