import { Router, type NextFunction, type Response } from 'express';
import multer from 'multer';
import crypto from 'node:crypto';
import { getDb, withTransaction } from '../db/database.ts';
import {
  STORAGE_BUCKETS,
  StorageError,
  assertBucketReady,
  deleteStoredObject,
  parseStoredKey,
  putObject
} from '../db/storage.ts';
import { type AuthedRequest, requireAuth, requirePermission, writeArabicAuditLog } from '../middleware/auth.ts';
import { detectImageFormat } from '../services/ocrUploadValidation.ts';
import { safeUploadDisplayName, sanitizeImageUpload } from '../utils/uploadMagic.ts';
import { parseRoomImagePaths } from '../services/roomPhotosAssistantService.ts';
import { broadcastEvent } from '../ws.ts';
import {
  MAX_ROOM_PHOTOS,
  MAX_ROOM_PHOTO_BYTES,
  isPhotoOrderPermutation,
  roomPhotoCountError
} from '../../src/lib/roomPhotos.ts';

/**
 * Room-photo management (feature 8 — رفع صور الغرف من الشاشة).
 *
 * The read side already existed: rooms.images_json (ordered array,
 * index 0 = cover) served by GET /api/rooms/:id/image/:index under
 * rooms.view, storage keys in the private Supabase bucket
 * `room-photos` (local disk otherwise). This router adds the write
 * side the Rooms page was missing:
 *
 *   GET    /api/rooms/:id/photos          rooms.view
 *   POST   /api/rooms/:id/photos          rooms.manage | rooms.photos
 *          multipart field `photos` (1..12 files; the UI compresses
 *          client-side and sends one request per photo so a weak
 *          reception device never builds a giant body)
 *   PUT    /api/rooms/:id/photos/order    rooms.manage | rooms.photos
 *          { order: number[] } exact permutation; first = cover
 *   DELETE /api/rooms/:id/photos/:index   rooms.manage | rooms.photos
 *
 * Every rejection is a specific Arabic message beside the button —
 * never silent, never a raw multer/platform error. Uploads are
 * all-or-nothing per request: every file is validated (magic bytes,
 * not the client-supplied MIME) before anything is stored, and a
 * storage/DB failure removes whatever was already stored.
 */

export const roomPhotosRouter = Router();

const canEditPhotos = requirePermission('rooms.manage', 'rooms.photos');

const photoUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_ROOM_PHOTO_BYTES, files: MAX_ROOM_PHOTOS, fields: 5, parts: MAX_ROOM_PHOTOS + 5, fieldSize: 1024 }
});

/** Multer errors → specific Arabic, next to the upload button. */
function uploadPhotos(req: AuthedRequest, res: Response, next: NextFunction): void {
  photoUpload.array('photos', MAX_ROOM_PHOTOS)(req, res, (err: unknown) => {
    if (!err) {
      next();
      return;
    }
    const code = (err as { code?: string }).code;
    if (code === 'LIMIT_FILE_SIZE') {
      res.status(413).json({
        error: 'PHOTO_TOO_LARGE',
        message: `صورة أكبر من الحد المسموح بعد الضغط (${MAX_ROOM_PHOTO_BYTES / 1024 / 1024} ميجا) — ارفعها من شاشة الغرف عشان تتضغط تلقائيًا، أو صغّرها وحاول تاني`
      });
      return;
    }
    if (code === 'LIMIT_FILE_COUNT' || code === 'LIMIT_UNEXPECTED_FILE') {
      res.status(400).json({
        error: 'TOO_MANY_PHOTOS',
        message: `الحد الأقصى ${MAX_ROOM_PHOTOS} صورة للغرفة في المرة الواحدة — قلّل العدد وحاول تاني`
      });
      return;
    }
    res.status(400).json({
      error: 'UPLOAD_INVALID',
      message: 'تعذّرت قراءة ملفات الصور المرفوعة — اختر الصور تاني وحاول مرة أخرى'
    });
  });
}

interface RoomPhotoRow {
  id: number;
  room_number: string;
  images_json: unknown;
}

async function getRoom(db: ReturnType<typeof getDb>, roomId: number, propertyId: number): Promise<RoomPhotoRow | undefined> {
  if (!Number.isInteger(roomId) || roomId <= 0) return undefined;
  return (await db
    .prepare('SELECT id, room_number, images_json FROM rooms WHERE id = ? AND property_id = ? AND is_active = true')
    .get(roomId, propertyId)) as RoomPhotoRow | undefined;
}

function photoList(roomId: number, paths: string[]) {
  return paths.map((_, index) => ({
    index,
    url: `/api/rooms/${roomId}/image/${index}`,
    cover: index === 0
  }));
}

function roomNotFound(res: Response): void {
  res.status(404).json({ error: 'ROOM_NOT_FOUND', message: 'الغرفة غير موجودة — حدّث الصفحة وحاول تاني' });
}

roomPhotosRouter.get('/rooms/:id/photos', requireAuth, requirePermission('rooms.view'), async (req: AuthedRequest, res) => {
  const room = await getRoom(getDb(), Number(req.params.id), req.user!.propertyId);
  if (!room) {
    roomNotFound(res);
    return;
  }
  const paths = parseRoomImagePaths(room.images_json);
  res.json({
    roomId: room.id,
    roomNumber: room.room_number,
    count: paths.length,
    max: MAX_ROOM_PHOTOS,
    photos: photoList(room.id, paths)
  });
});

roomPhotosRouter.post('/rooms/:id/photos', requireAuth, canEditPhotos, uploadPhotos, async (req: AuthedRequest, res) => {
  const pid = req.user!.propertyId;
  const roomId = Number(req.params.id);
  const db = getDb();
  const room = await getRoom(db, roomId, pid);
  if (!room) {
    roomNotFound(res);
    return;
  }
  const files = (req as AuthedRequest & { files?: Express.Multer.File[] }).files || [];
  if (files.length === 0) {
    res.status(400).json({ error: 'NO_PHOTOS', message: 'اختر صورة واحدة على الأقل للرفع (حقل photos)' });
    return;
  }
  const existing = parseRoomImagePaths(room.images_json);
  const countError = roomPhotoCountError(existing.length, files.length);
  if (countError) {
    res.status(400).json({ error: 'TOO_MANY_PHOTOS', message: countError });
    return;
  }

  // Validate EVERY file before storing anything (all-or-nothing).
  // Magic bytes decide the format — a text file renamed .jpg, an
  // empty file and a GIF all get the same clear Arabic refusal
  // naming the file. The UI compresses to JPEG first, so a refusal
  // here means the upload bypassed the screen.
  const validated: Array<{ buffer: Buffer; ext: string; contentType: string }> = [];
  for (const file of files) {
    const fmt = file.buffer?.length ? detectImageFormat(file.buffer.subarray(0, 12)) : null;
    // Magic bytes alone accept a 12-byte fake header, a truncated file,
    // a dimension bomb (100000x100000 header) and a polyglot (real JPEG
    // + appended script). Decode server-side with a pixel cap and store
    // the RE-ENCODED bytes: what comes back is a clean image of the
    // detected format, nothing appended, no EXIF payload.
    const clean = fmt ? await sanitizeImageUpload(file.buffer, fmt, 25_000_000) : null;
    if (!fmt || !clean || clean.length === 0) {
      const safeName = safeUploadDisplayName(file.originalname);
      res.status(400).json({
        error: 'INVALID_PHOTO_TYPE',
        message: `«${safeName}» مش صورة سليمة بصيغة مسموحة — الصيغ المسموحة JPEG أو PNG أو WebP بس. اختر صورة تانية وحاول مرة أخرى`
      });
      return;
    }
    validated.push({
      buffer: clean,
      ext: fmt === 'jpeg' ? 'jpg' : fmt,
      contentType: `image/${fmt}`
    });
  }

  const storedKeys: string[] = [];
  try {
    await assertBucketReady(STORAGE_BUCKETS.roomPhotos);
    for (const v of validated) {
      const name = `room-${roomId}/${Date.now()}-${crypto.randomBytes(6).toString('hex')}.${v.ext}`;
      storedKeys.push(await putObject(STORAGE_BUCKETS.roomPhotos, name, v.buffer, v.contentType));
    }

    // Re-read inside the transaction and re-check the cap: another
    // manager may have uploaded while these bytes were in flight.
    const outcome = await withTransaction(async () => {
      const db = getDb();
      const fresh = await getRoom(db, roomId, pid);
      if (!fresh) return { ok: false as const, status: 404, error: 'ROOM_NOT_FOUND', message: 'الغرفة غير موجودة — حدّث الصفحة وحاول تاني' };
      const current = parseRoomImagePaths(fresh.images_json);
      const err = roomPhotoCountError(current.length, storedKeys.length);
      if (err) return { ok: false as const, status: 409, error: 'TOO_MANY_PHOTOS', message: err };
      const next = [...current, ...storedKeys];
      await db.prepare('UPDATE rooms SET images_json = ? WHERE id = ? AND property_id = ?').run(JSON.stringify(next), roomId, pid);
      await writeArabicAuditLog(db, {
        propertyId: pid,
        userId: req.user!.id,
        username: req.user!.username,
        action: 'ROOM_PHOTOS_UPLOAD',
        entityType: 'room',
        entityId: roomId,
        entityLabel: `غرفة ${fresh.room_number}`,
        messageAr: `رفع ${storedKeys.length} صورة لغرفة ${fresh.room_number} (الإجمالي ${next.length} من ${MAX_ROOM_PHOTOS})`,
        before: { count: current.length },
        after: { count: next.length, added: storedKeys }
      });
      return { ok: true as const, paths: next, roomNumber: fresh.room_number };
    });

    if (!outcome.ok) {
      await Promise.all(storedKeys.map((k) => deleteStoredObject(k)));
      res.status(outcome.status).json({ error: outcome.error, message: outcome.message });
      return;
    }
    broadcastEvent(pid, 'ROOMS_CHANGED', { roomId });
    res.status(201).json({
      roomId,
      roomNumber: outcome.roomNumber,
      count: outcome.paths.length,
      max: MAX_ROOM_PHOTOS,
      added: storedKeys.length,
      photos: photoList(roomId, outcome.paths)
    });
  } catch (err) {
    await Promise.all(storedKeys.map((k) => deleteStoredObject(k)));
    if (err instanceof StorageError) {
      res.status(err.status).json({ error: err.code, message: err.message });
      return;
    }
    throw err;
  }
});

roomPhotosRouter.put('/rooms/:id/photos/order', requireAuth, canEditPhotos, async (req: AuthedRequest, res) => {
  const pid = req.user!.propertyId;
  const roomId = Number(req.params.id);
  const order = (req.body || {}).order;
  const outcome = await withTransaction(async () => {
    const db = getDb();
    const room = await getRoom(db, roomId, pid);
    if (!room) return { ok: false as const, status: 404, error: 'ROOM_NOT_FOUND', message: 'الغرفة غير موجودة — حدّث الصفحة وحاول تاني' };
    const current = parseRoomImagePaths(room.images_json);
    if (!isPhotoOrderPermutation(order, current.length)) {
      return {
        ok: false as const,
        status: 409,
        error: 'PHOTO_ORDER_STALE',
        message: 'ترتيب الصور اتغيّر من مكان تاني أو العدد اختلف — حدّث الصفحة ورتّب تاني'
      };
    }
    const next = order.map((i) => current[i]);
    await db.prepare('UPDATE rooms SET images_json = ? WHERE id = ? AND property_id = ?').run(JSON.stringify(next), roomId, pid);
    await writeArabicAuditLog(db, {
      propertyId: pid,
      userId: req.user!.id,
      username: req.user!.username,
      action: 'ROOM_PHOTOS_REORDER',
      entityType: 'room',
      entityId: roomId,
      entityLabel: `غرفة ${room.room_number}`,
      messageAr: `إعادة ترتيب صور غرفة ${room.room_number} (${next.length} صورة — الأولى هي الغلاف)`,
      before: { order: current },
      after: { order: next }
    });
    return { ok: true as const, paths: next, roomNumber: room.room_number };
  });
  if (!outcome.ok) {
    res.status(outcome.status).json({ error: outcome.error, message: outcome.message });
    return;
  }
  broadcastEvent(pid, 'ROOMS_CHANGED', { roomId });
  res.json({ roomId, roomNumber: outcome.roomNumber, count: outcome.paths.length, max: MAX_ROOM_PHOTOS, photos: photoList(roomId, outcome.paths) });
});

roomPhotosRouter.delete('/rooms/:id/photos/:index', requireAuth, canEditPhotos, async (req: AuthedRequest, res) => {
  const pid = req.user!.propertyId;
  const roomId = Number(req.params.id);
  const index = Number(req.params.index);
  const outcome = await withTransaction(async () => {
    const db = getDb();
    const room = await getRoom(db, roomId, pid);
    if (!room) return { ok: false as const, status: 404, error: 'ROOM_NOT_FOUND', message: 'الغرفة غير موجودة — حدّث الصفحة وحاول تاني' };
    const current = parseRoomImagePaths(room.images_json);
    if (!Number.isInteger(index) || index < 0 || index >= current.length) {
      return {
        ok: false as const,
        status: 404,
        error: 'PHOTO_NOT_FOUND',
        message: 'الصورة دي مش موجودة (يمكن اتحذفت من مكان تاني) — حدّث الصفحة وحاول تاني'
      };
    }
    const removed = current[index];
    const next = current.filter((_, i) => i !== index);
    await db.prepare('UPDATE rooms SET images_json = ? WHERE id = ? AND property_id = ?').run(JSON.stringify(next), roomId, pid);
    await writeArabicAuditLog(db, {
      propertyId: pid,
      userId: req.user!.id,
      username: req.user!.username,
      action: 'ROOM_PHOTO_DELETE',
      entityType: 'room',
      entityId: roomId,
      entityLabel: `غرفة ${room.room_number}`,
      messageAr: `حذف صورة رقم ${index + 1} من غرفة ${room.room_number} (المتبقي ${next.length})`,
      before: { count: current.length, removed },
      after: { count: next.length }
    });
    return { ok: true as const, paths: next, roomNumber: room.room_number, removed };
  });
  if (!outcome.ok) {
    res.status(outcome.status).json({ error: outcome.error, message: outcome.message });
    return;
  }
  // The DB row is the record; the file delete is best-effort and only
  // for canonical room-photos keys this feature created. A legacy
  // relative path is merely unlinked from the room — its file may be
  // shared/planted outside this flow and is never deleted here.
  const parsed = parseStoredKey(outcome.removed);
  if (parsed && parsed.bucket === STORAGE_BUCKETS.roomPhotos) {
    // QA 2026-12-27: the same key planted/shared in another room
    // (or another property) must survive this room's delete — only
    // unlink the file when no room references it any more.
    const holders = (await getDb()
      .prepare('SELECT images_json FROM rooms WHERE images_json LIKE ? ESCAPE \'\\\'')
      .all(`%${outcome.removed.replace(/[\\%_]/g, (c) => `\\${c}`)}%`)) as Array<{ images_json: unknown }>;
    const stillReferenced = holders.some((h) => parseRoomImagePaths(h.images_json).includes(outcome.removed));
    if (!stillReferenced) await deleteStoredObject(outcome.removed);
  }
  broadcastEvent(pid, 'ROOMS_CHANGED', { roomId });
  res.json({ roomId, roomNumber: outcome.roomNumber, count: outcome.paths.length, max: MAX_ROOM_PHOTOS, photos: photoList(roomId, outcome.paths) });
});
