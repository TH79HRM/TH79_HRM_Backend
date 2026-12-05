import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildContentDisposition,
  gridfsAssetFields,
  isAllowedUploadFile
} from '../src/utils/uploadHelpers.js';

test('isAllowedUploadFile validates PDF/image MIMEs and empty-MIME extension fallback', () => {
  assert.equal(isAllowedUploadFile({ originalname: 'syll.pdf', mimetype: 'application/pdf' }), true);
  assert.equal(isAllowedUploadFile({ originalname: 'cccd.jpg', mimetype: 'image/jpeg' }), true);
  assert.equal(isAllowedUploadFile({ originalname: 'scan.pdf', mimetype: '' }), true);
  assert.equal(isAllowedUploadFile({ originalname: 'avatar.png', mimetype: 'application/octet-stream' }, { allowPdf: false }), true);
  assert.equal(isAllowedUploadFile({ originalname: 'cv.pdf', mimetype: 'application/pdf' }, { allowPdf: false }), false);
  assert.equal(isAllowedUploadFile({ originalname: 'virus.exe', mimetype: 'application/x-msdownload' }), false);
});

test('buildContentDisposition safely encodes Vietnamese filenames and prevents header injection', () => {
  const inline = buildContentDisposition({ originalName: 'Sơ yếu lý lịch\r\n.pdf', attachment: false });
  assert.equal(inline.startsWith('inline; filename*=UTF-8\'\''), true);
  assert.equal(inline.includes('\r'), false);
  assert.equal(inline.includes('\n'), false);

  const dl = buildContentDisposition({ originalName: 'hop-dong.pdf', attachment: true });
  assert.equal(dl, "attachment; filename*=UTF-8''hop-dong.pdf");
});

test('gridfsAssetFields marks storage_provider=gridfs and clears legacy cloudinary fields', () => {
  const fields = gridfsAssetFields({ gridfs_file_id: '675000000000000000000001' });
  assert.equal(fields.storage_provider, 'gridfs');
  assert.equal(fields.gridfs_file_id, '675000000000000000000001');
  assert.equal(fields.cloudinary_public_id, null);
  assert.equal(fields.cloudinary_secure_url, null);
});
