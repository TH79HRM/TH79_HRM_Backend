import path from 'path';

export function isAllowedUploadFile(file, { allowPdf = true } = {}) {
  if (!file) return false;
  const mime = String(file.mimetype || '').toLowerCase();
  const ext = path.extname(String(file.originalname || '')).toLowerCase();
  const imgMime = /^image\/(png|jpe?g|webp)$/.test(mime);
  const imgExt = ['.png', '.jpg', '.jpeg', '.webp'].includes(ext);
  const pdfMime = allowPdf && /^application\/(pdf|x-pdf)$/.test(mime);
  const pdfExt = allowPdf && ext === '.pdf';
  return imgMime || pdfMime || ((!mime || mime === 'application/octet-stream') && (imgExt || pdfExt));
}

export function buildContentDisposition({ originalName = 'file', attachment = false } = {}) {
  const cleanName = String(originalName || 'file').replace(/[\r\n"]/g, '_');
  const type = attachment ? 'attachment' : 'inline';
  return `${type}; filename*=UTF-8''${encodeURIComponent(cleanName)}`;
}

export function gridfsAssetFields(result = {}) {
  return {
    storage_provider: 'gridfs',
    gridfs_file_id: result.gridfs_file_id || null,
    cloudinary_public_id: null,
    cloudinary_asset_id: null,
    cloudinary_secure_url: null,
    cloudinary_resource_type: null,
    cloudinary_delivery_type: null,
    cloudinary_format: null,
    cloudinary_version: null
  };
}
