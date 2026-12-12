import type { Db } from '../db/database.ts';
import { getSetting } from './fxService.ts';


/**
 * Geofence — is the employee physically at the hotel when they tap
 * check-in/out on their personal board?
 *
 * The hotel location is a manager-owned setting (hotel_latitude /
 * hotel_longitude, empty until the manager sets it). An unset location
 * NEVER implicitly allows: it denies with NOT_CONFIGURED.
 */

export type GeofenceReason = 'OK' | 'NOT_CONFIGURED' | 'OUT_OF_RANGE';

export interface GeofenceConfig {
  latitude: number | null;
  longitude: number | null;
  radiusM: number;
  configured: boolean;
}

export interface GeofenceCheck {
  allowed: boolean;
  /** Distance from the hotel in metres (rounded), null when unconfigured. */
  distanceM: number | null;
  reason: GeofenceReason;
  messageAr: string;
  hotelLatitude: number | null;
  hotelLongitude: number | null;
  radiusM: number;
}

export const DEFAULT_GEOFENCE_RADIUS_M = 150;

export async function getGeofenceConfig(db: Db, propertyId: number): Promise<GeofenceConfig> {
  const latRaw = (await getSetting(db, propertyId, 'hotel_latitude', '')).trim();
  const lngRaw = (await getSetting(db, propertyId, 'hotel_longitude', '')).trim();
  const lat = latRaw === '' ? NaN : Number(latRaw);
  const lng = lngRaw === '' ? NaN : Number(lngRaw);
  const radiusRaw = Number(await getSetting(db, propertyId, 'hotel_geofence_radius_m', String(DEFAULT_GEOFENCE_RADIUS_M)));
  const radiusM = Number.isFinite(radiusRaw) ? Math.min(5000, Math.max(10, Math.round(radiusRaw))) : DEFAULT_GEOFENCE_RADIUS_M;
  const configured =
    Number.isFinite(lat) && Number.isFinite(lng) && lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180;
  return {
    latitude: configured ? lat : null,
    longitude: configured ? lng : null,
    radiusM,
    configured
  };
}

/** Haversine distance in metres between two WGS-84 points. */
export function haversineMeters(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const R = 6371000;
  const toRad = (d: number): number => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
  return 2 * R * Math.asin(Math.sqrt(a));
}

/**
 * Evaluate a board check-in/out position. Never throws for a
 * misconfigured hotel — it denies with NOT_CONFIGURED instead, so the
 * caller can log the attempt and answer 409.
 */
export async function checkGeofence(db: Db, propertyId: number, latitude: number, longitude: number): Promise<GeofenceCheck> {
  const cfg = await getGeofenceConfig(db, propertyId);
  if (!cfg.configured || cfg.latitude === null || cfg.longitude === null) {
    return {
      allowed: false,
      distanceM: null,
      reason: 'NOT_CONFIGURED',
      messageAr: 'لم يحدد المدير موقع الفندق بعد — لا يمكن تسجيل الحضور حتى يحدد المدير إحداثيات الفندق من الإعدادات',
      hotelLatitude: null,
      hotelLongitude: null,
      radiusM: cfg.radiusM
    };
  }
  const distanceM = Math.round(haversineMeters(cfg.latitude, cfg.longitude, latitude, longitude));
  if (distanceM > cfg.radiusM) {
    return {
      allowed: false,
      distanceM,
      reason: 'OUT_OF_RANGE',
      messageAr: `أنت خارج نطاق الفندق — تبعد ${distanceM} م عن الفندق (المسموح ${cfg.radiusM} م). سجّل حضورك وأنت داخل الفندق`,
      hotelLatitude: cfg.latitude,
      hotelLongitude: cfg.longitude,
      radiusM: cfg.radiusM
    };
  }
  return {
    allowed: true,
    distanceM,
    reason: 'OK',
    messageAr: `داخل نطاق الفندق (${distanceM} م)`,
    hotelLatitude: cfg.latitude,
    hotelLongitude: cfg.longitude,
    radiusM: cfg.radiusM
  };
}
