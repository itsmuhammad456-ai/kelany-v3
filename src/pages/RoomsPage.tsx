import React, { useEffect, useMemo, useState } from 'react';
import { HelpTip } from '../components/HelpTip';
import { HELP } from '../lib/helpTexts';
import { BedDouble, Plus, Pencil, Building2, Layers, Tag, X, AlertTriangle, Trash2, RotateCcw, Home, Camera } from 'lucide-react';
import type { HotelProperty, Lang, UserSession } from '../types';
import { apiFetch } from '../lib/api';
import { fmtMoney } from '../i18n';
import { Pagination, paginate, usePagination, useViewportPerPage } from '../components/Pagination';
import { errMessage } from '../lib/errors';
import { RoomPhotosModal } from '../components/RoomPhotosModal';
import { roomPhotoCount } from '../lib/roomPhotos';

const ROOM_STATUSES = ['AVAILABLE', 'RESERVED', 'OCCUPIED', 'DIRTY', 'CLEANING', 'MAINTENANCE', 'OUT_OF_SERVICE'] as const;

const STATUS_BADGE: Record<string, string> = {
  AVAILABLE: 'bg-emerald-100 text-emerald-800 border-emerald-200',
  RESERVED: 'bg-amber-100 text-amber-800 border-amber-200',
  OCCUPIED: 'bg-blue-100 text-blue-800 border-blue-200',
  DIRTY: 'bg-orange-100 text-orange-800 border-orange-200',
  CLEANING: 'bg-cyan-100 text-cyan-800 border-cyan-200',
  MAINTENANCE: 'bg-rose-100 text-rose-800 border-rose-200',
  OUT_OF_SERVICE: 'bg-slate-200 text-slate-800 border-slate-300'
};

const STATUS_AR: Record<string, string> = {
  AVAILABLE: 'متاحة',
  RESERVED: 'محجوزة',
  OCCUPIED: 'مشغولة',
  DIRTY: 'تحتاج تنظيف',
  CLEANING: 'قيد التنظيف',
  MAINTENANCE: 'صيانة',
  OUT_OF_SERVICE: 'خارج الخدمة'
};

interface RoomRow {
  id: number;
  room_number: string;
  status: string;
  hk_status?: string;
  building_id: number;
  floor_id: number;
  room_type_id: number;
  room_type_name_ar: string;
  room_type_name_en: string;
  building_name_ar: string;
  floor_name_ar: string;
  base_rate: number;
  effective_rate: number;
  base_rate_override: number | null;
  notes?: string;
  images_json?: unknown;
  is_active: number;
  current_guest_info?: string;
}
interface Building { id: number; name_ar: string; name_en: string; code: string; is_active: number }
interface Floor { id: number; building_id: number; floor_number: number; name_ar: string; name_en: string }
interface RoomType {
  id: number; code: string; name_ar: string; name_en: string; base_rate: number;
  max_adults: number; max_children: number; amenities_json: string;
  description_ar?: string; description_en?: string; rooms_count?: number;
}
interface RatePlan {
  id: number; code: string; name_ar: string; name_en: string; meal_plan: string;
  room_type_id: number | null; corporate_account_id: number | null;
  multiplier: number; fixed_rate: number | null;
  start_date: string | null; end_date: string | null; is_active: number;
}
interface Meta {
  buildings: Building[];
  floors: Floor[];
  roomTypes: RoomType[];
  ratePlans: RatePlan[];
  roomStats?: Array<{ status: string; c: number }>;
}

// Composite suite: a parent unit of child rooms. Each child keeps its own
// price and can be booked individually; the whole suite has its own price
// and is bookable ONLY when every child room is free.
interface SuiteChild {
  room_id: number;
  room_number: string;
  room_type_id: number;
  room_type_name_ar: string;
  room_type_name_en: string;
  status: string;
  bathroom_type: string;
  effective_rate: number;
  max_adults: number;
  max_children: number;
  available?: boolean;
}
interface SuiteRow {
  id: number;
  code: string;
  name_ar: string;
  name_en: string;
  building_id: number | null;
  floor_id: number | null;
  building_name_ar?: string;
  floor_name_ar?: string;
  whole_rate: number;
  max_adults: number;
  max_children: number;
  description_ar: string;
  description_en: string;
  is_active: number;
  children: SuiteChild[];
  status: 'FREE' | 'PARTIAL' | 'FULL';
  available: boolean;
  blockedRooms: string[];
}

const BATHROOM_AR: Record<string, string> = {
  PRIVATE: 'حمام خاص',
  SHARED: 'حمام مشترك',
  EXTERNAL: 'حمام خارجي'
};

const SUITE_STATUS_AR: Record<string, string> = {
  FREE: 'متاح كاملاً',
  PARTIAL: 'مشغول جزئياً',
  FULL: 'محجوز بالكامل'
};

const SUITE_STATUS_CLS: Record<string, string> = {
  FREE: 'bg-emerald-100 text-emerald-800 border-emerald-200',
  PARTIAL: 'bg-amber-100 text-amber-800 border-amber-200',
  FULL: 'bg-rose-100 text-rose-800 border-rose-200'
};

type Tab = 'rooms' | 'types' | 'buildings' | 'pricing' | 'suites';

function ModalShell({ title, onClose, children }: { title: string; onClose: () => void; children: React.ReactNode }) {
  return (
    <div className="fixed inset-0 bg-black/55 backdrop-blur-xs z-50 flex items-center justify-center p-4">
      <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-700 w-full max-w-lg max-h-[90dvh] flex flex-col shadow-2xl">
        <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
          <h3 className="font-extrabold text-base text-slate-900 dark:text-white">{title}</h3>
          <button onClick={onClose} className="p-1.5 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"><X className="w-5 h-5" /></button>
        </div>
        <div className="p-5 overflow-y-auto space-y-3 text-xs flex-1">{children}</div>
      </div>
    </div>
  );
}

export const RoomsPage: React.FC<{ lang: Lang; property: HotelProperty | null; user: UserSession; refreshSignal: number; initialAction?: string | null; onActionConsumed?: () => void }> = ({
  lang,
  property,
  user,
  refreshSignal,
  initialAction,
  onActionConsumed
}) => {
  const ar = lang === 'ar';
  const cur = property?.currency || 'EGP';
  const canManage = new Set(user.permissions).has('rooms.manage');
  const canEditPhotos = canManage || new Set(user.permissions).has('rooms.photos');
  const [rooms, setRooms] = useState<RoomRow[]>([]);
  const [meta, setMeta] = useState<Meta>({ buildings: [], floors: [], roomTypes: [], ratePlans: [] });
  const [suites, setSuites] = useState<SuiteRow[]>([]);
  const [tab, setTab] = useState<Tab>('rooms');
  const [error, setError] = useState('');
  const [msg, setMsg] = useState('');
  const [saving, setSaving] = useState(false);

  // Rooms filters
  const [filterStatus, setFilterStatus] = useState('');
  const [filterBuilding, setFilterBuilding] = useState('');
  const [filterType, setFilterType] = useState('');
  const [search, setSearch] = useState('');

  // Popups: one state per modal, null = closed.
  const [roomModal, setRoomModal] = useState<{ id?: number; room_number: string; building_id: number; floor_id: number; room_type_id: number; base_rate_override: string; notes: string; status: string } | null>(null);
  const [typeModal, setTypeModal] = useState<{ id?: number; name_ar: string; name_en: string; base_rate: string; max_adults: number; max_children: number; amenities: string; description_ar: string; description_en: string } | null>(null);
  const [buildingModal, setBuildingModal] = useState<{ id?: number; name_ar: string; name_en: string; code: string } | null>(null);
  const [floorModal, setFloorModal] = useState<{ id?: number; building_id: number; floor_number: string; name_ar: string; name_en: string } | null>(null);
  const [planModal, setPlanModal] = useState<{ id?: number; name_ar: string; name_en: string; meal_plan: string; room_type_id: string; multiplier: string; fixed_rate: string; start_date: string; end_date: string; is_active: boolean } | null>(null);
  const [statusModal, setStatusModal] = useState<{ room: RoomRow; status: string; reason: string } | null>(null);
  const [suiteModal, setSuiteModal] = useState<{ id?: number; name_ar: string; name_en: string; building_id: number; floor_id: number; whole_rate: string; max_adults: number; max_children: number; description_ar: string; description_en: string; roomIds: number[] } | null>(null);
  const [addChildModal, setAddChildModal] = useState<{ suite: SuiteRow; roomId: string } | null>(null);
  const [photosRoom, setPhotosRoom] = useState<RoomRow | null>(null);

  // Bulk selection (program item 20, GAP §20): checkboxes on the room
  // cards + «select all» for the visible page. Selection is page- and
  // filter-scoped — it clears whenever the tab/filters/search change.
  const [selected, setSelected] = useState<ReadonlySet<number>>(new Set());
  const [bulkModal, setBulkModal] = useState<{ action: 'status' | 'price' | 'deactivate'; status: string; price: string; reason: string } | null>(null);

  const load = async () => {
    try {
      const [rRes, mRes, sRes] = await Promise.all([
        apiFetch<{ rooms: RoomRow[] }>('/api/rooms'),
        apiFetch<Meta>('/api/rooms/meta'),
        apiFetch<{ suites: SuiteRow[] }>('/api/rooms/suites')
      ]);
      setRooms(rRes.rooms);
      setMeta(mRes);
      setSuites(sRes.suites || []);
    } catch (e: unknown) {
      setError(errMessage(e));
    }
  };

  // Rooms that do not belong to any suite yet (a room belongs to one suite max).
  const roomsInSuites = useMemo(() => new Set(suites.flatMap(s => s.children.map(c => c.room_id))), [suites]);
  const freeRoomsForSuite = rooms.filter(r => r.is_active && !roomsInSuites.has(r.id));

  useEffect(() => { load(); }, [refreshSignal]);

  // Quick action from the home screen: open the add-room popup once,
  // with the same defaults as the page's own «إضافة غرفة» button. The
  // popup waits for the meta (buildings / floors / types) to load so
  // the defaults are real ids, not 0.
  useEffect(() => {
    if (initialAction === 'new-room' && meta.buildings.length > 0 && meta.roomTypes.length > 0) {
      setTab('rooms');
      setRoomModal({ room_number: '', building_id: meta.buildings[0].id, floor_id: meta.floors[0]?.id || 0, room_type_id: meta.roomTypes[0].id, base_rate_override: '', notes: '', status: 'AVAILABLE' });
      onActionConsumed?.();
    }
  }, [initialAction, meta, onActionConsumed]);

  const stats = useMemo(() => {
    const byStatus: Record<string, number> = {};
    (meta.roomStats || []).forEach(s => { byStatus[s.status] = s.c; });
    return {
      total: rooms.length,
      available: byStatus.AVAILABLE || 0,
      occupied: byStatus.OCCUPIED || 0,
      maintenance: (byStatus.MAINTENANCE || 0) + (byStatus.OUT_OF_SERVICE || 0)
    };
  }, [rooms, meta]);

  const visibleRooms = rooms.filter(r =>
    (!filterStatus || r.status === filterStatus) &&
    (!filterBuilding || String(r.building_id) === filterBuilding) &&
    (!filterType || String(r.room_type_id) === filterType) &&
    (!search || r.room_number.includes(search) || r.room_type_name_ar.includes(search))
  );
  // No scrolling: 8 room cards per page (2 rows of 4), numbered pages.
  // Fewer per page on smaller screens so nothing clips.
  const roomsPerPage = useViewportPerPage(8, 6, 4);
  const roomsPager = usePagination(visibleRooms.length, roomsPerPage, [tab, filterStatus, filterBuilding, filterType, search].join('|'));
  const pageRooms = paginate(visibleRooms, roomsPager.page, roomsPerPage);

  // Bulk selection is scoped to what is visible: clear it when the
  // tab, filters or search change (same key that resets the pager).
  const selectionKey = [tab, filterStatus, filterBuilding, filterType, search].join('|');
  useEffect(() => { setSelected(new Set()); }, [selectionKey]);
  const selectedRooms = useMemo(() => rooms.filter(r => selected.has(r.id)), [rooms, selected]);
  const allPageSelected = pageRooms.length > 0 && pageRooms.every(r => selected.has(r.id));
  const toggleRoom = (id: number) => setSelected(prev => {
    const next = new Set(prev);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });
  const togglePage = () => setSelected(prev => {
    const next = new Set(prev);
    if (allPageSelected) pageRooms.forEach(r => next.delete(r.id));
    else pageRooms.forEach(r => next.add(r.id));
    return next;
  });

  const submitBulk = async () => {
    if (!bulkModal || selected.size === 0) return;
    if (bulkModal.action === 'price') {
      const v = bulkModal.price.trim();
      if (v !== '' && (Number.isNaN(Number(v)) || Number(v) < 0)) {
        setError(ar ? 'السعر الجماعي لا يمكن أن يكون سالباً' : 'Bulk price cannot be negative');
        return;
      }
    }
    setSaving(true);
    setError('');
    try {
      const body: Record<string, unknown> = { roomIds: [...selected], action: bulkModal.action };
      if (bulkModal.action === 'status') {
        body.status = bulkModal.status;
        if (bulkModal.reason.trim()) body.reason = bulkModal.reason.trim();
      }
      if (bulkModal.action === 'price') body.baseRateOverride = bulkModal.price.trim() === '' ? null : Number(bulkModal.price);
      const res = await apiFetch<{ ok: boolean; count: number }>('/api/rooms/bulk', { method: 'POST', body: JSON.stringify(body) });
      const what = bulkModal.action === 'status'
        ? (ar ? `تغيير الحالة إلى ${STATUS_AR[bulkModal.status] || bulkModal.status}` : `status → ${bulkModal.status}`)
        : bulkModal.action === 'price'
          ? (ar ? 'تغيير السعر' : 'price change')
          : (ar ? 'الإيقاف' : 'deactivation');
      setMsg(ar ? `تم ${what} لـ ${res.count} غرفة` : `Applied ${what} to ${res.count} rooms`);
      setBulkModal(null);
      setSelected(new Set());
      load();
    } catch (e: unknown) { setError(errMessage(e)); } finally { setSaving(false); }
  };

  const floorsFor = (buildingId: number) => meta.floors.filter(f => f.building_id === buildingId);
  const typeOf = (id: number) => meta.roomTypes.find(t => t.id === id);

  const saveRoom = async () => {
    if (!roomModal) return;
    if (!roomModal.room_number.trim()) { setError(ar ? 'رقم الغرفة مطلوب' : 'Room number is required'); return; }
    setSaving(true);
    setError('');
    try {
      const body = {
        buildingId: roomModal.building_id,
        floorId: roomModal.floor_id,
        roomTypeId: roomModal.room_type_id,
        roomNumber: roomModal.room_number.trim(),
        baseRateOverride: roomModal.base_rate_override === '' ? null : Number(roomModal.base_rate_override),
        notes: roomModal.notes,
        ...(roomModal.id ? { status: roomModal.status } : {})
      };
      if (roomModal.id) await apiFetch(`/api/rooms/${roomModal.id}`, { method: 'PATCH', body: JSON.stringify(body) });
      else await apiFetch('/api/rooms', { method: 'POST', body: JSON.stringify(body) });
      setRoomModal(null);
      load();
    } catch (e: unknown) { setError(errMessage(e)); } finally { setSaving(false); }
  };

  const saveType = async () => {
    if (!typeModal) return;
    if (!typeModal.name_ar.trim() || !typeModal.name_en.trim()) { setError(ar ? 'اسم النوع مطلوب بالعربية والإنجليزية' : 'Type name is required in Arabic and English'); return; }
    if (Number(typeModal.base_rate) < 0) { setError(ar ? 'السعر الأساسي لا يمكن أن يكون سالباً' : 'Base rate cannot be negative'); return; }
    setSaving(true);
    setError('');
    try {
      const body = {
        nameAr: typeModal.name_ar, nameEn: typeModal.name_en,
        baseRate: Number(typeModal.base_rate), maxAdults: typeModal.max_adults, maxChildren: typeModal.max_children,
        amenities: typeModal.amenities.split(',').map(s => s.trim()).filter(Boolean),
        descriptionAr: typeModal.description_ar, descriptionEn: typeModal.description_en
      };
      if (typeModal.id) await apiFetch(`/api/rooms/types/${typeModal.id}`, { method: 'PATCH', body: JSON.stringify(body) });
      else await apiFetch('/api/rooms/types', { method: 'POST', body: JSON.stringify(body) });
      setTypeModal(null);
      load();
    } catch (e: unknown) { setError(errMessage(e)); } finally { setSaving(false); }
  };

  const saveBuilding = async () => {
    if (!buildingModal) return;
    if (!buildingModal.name_ar.trim() || !buildingModal.name_en.trim()) { setError(ar ? 'اسم المبنى مطلوب بالعربية والإنجليزية' : 'Building name is required in Arabic and English'); return; }
    setSaving(true);
    setError('');
    try {
      const body = { nameAr: buildingModal.name_ar, nameEn: buildingModal.name_en, ...(buildingModal.code ? { code: buildingModal.code } : {}) };
      if (buildingModal.id) await apiFetch(`/api/rooms/buildings/${buildingModal.id}`, { method: 'PATCH', body: JSON.stringify(body) });
      else await apiFetch('/api/rooms/buildings', { method: 'POST', body: JSON.stringify(body) });
      setBuildingModal(null);
      load();
    } catch (e: unknown) { setError(errMessage(e)); } finally { setSaving(false); }
  };

  const saveFloor = async () => {
    if (!floorModal) return;
    setSaving(true);
    setError('');
    try {
      if (floorModal.id) {
        await apiFetch(`/api/rooms/floors/${floorModal.id}`, { method: 'PATCH', body: JSON.stringify({ nameAr: floorModal.name_ar, nameEn: floorModal.name_en }) });
      } else {
        await apiFetch('/api/rooms/floors', {
          method: 'POST',
          body: JSON.stringify({ buildingId: floorModal.building_id, floorNumber: Number(floorModal.floor_number), nameAr: floorModal.name_ar, nameEn: floorModal.name_en })
        });
      }
      setFloorModal(null);
      load();
    } catch (e: unknown) { setError(errMessage(e)); } finally { setSaving(false); }
  };

  const savePlan = async () => {
    if (!planModal) return;
    if (!planModal.name_ar.trim() || !planModal.name_en.trim()) { setError(ar ? 'اسم خطة السعر مطلوب' : 'Rate plan name is required'); return; }
    if (planModal.start_date && planModal.end_date && planModal.end_date < planModal.start_date) {
      setError(ar ? 'تاريخ النهاية يجب أن يكون بعد تاريخ البداية' : 'End date must be after start date');
      return;
    }
    setSaving(true);
    setError('');
    try {
      const body = {
        nameAr: planModal.name_ar, nameEn: planModal.name_en, mealPlan: planModal.meal_plan,
        roomTypeId: planModal.room_type_id ? Number(planModal.room_type_id) : null,
        multiplier: planModal.multiplier === '' ? 1 : Number(planModal.multiplier),
        fixedRate: planModal.fixed_rate === '' ? null : Number(planModal.fixed_rate),
        startDate: planModal.start_date || null, endDate: planModal.end_date || null,
        isActive: planModal.is_active
      };
      if (planModal.id) await apiFetch(`/api/rooms/rate-plans/${planModal.id}`, { method: 'PATCH', body: JSON.stringify(body) });
      else await apiFetch('/api/rooms/rate-plans', { method: 'POST', body: JSON.stringify(body) });
      setPlanModal(null);
      load();
    } catch (e: unknown) { setError(errMessage(e)); } finally { setSaving(false); }
  };

  const saveSuite = async () => {
    if (!suiteModal) return;
    if (!suiteModal.name_ar.trim() || !suiteModal.name_en.trim()) { setError(ar ? 'اسم السويت مطلوب بالعربية والإنجليزية' : 'Suite name is required in Arabic and English'); return; }
    if (Number(suiteModal.whole_rate) <= 0) { setError(ar ? 'سعر السويت الكامل يجب أن يكون أكبر من صفر' : 'Whole-suite price must be greater than zero'); return; }
    if (!suiteModal.id && suiteModal.roomIds.length < 2) { setError(ar ? 'اختر غرفتين على الأقل للسويت' : 'Select at least 2 rooms for the suite'); return; }
    setSaving(true);
    setError('');
    try {
      if (suiteModal.id) {
        await apiFetch(`/api/rooms/suites/${suiteModal.id}`, {
          method: 'PATCH',
          body: JSON.stringify({
            nameAr: suiteModal.name_ar, nameEn: suiteModal.name_en,
            buildingId: suiteModal.building_id, floorId: suiteModal.floor_id,
            wholeRate: Number(suiteModal.whole_rate),
            maxAdults: suiteModal.max_adults, maxChildren: suiteModal.max_children,
            descriptionAr: suiteModal.description_ar, descriptionEn: suiteModal.description_en
          })
        });
      } else {
        await apiFetch('/api/rooms/suites', {
          method: 'POST',
          body: JSON.stringify({
            nameAr: suiteModal.name_ar, nameEn: suiteModal.name_en,
            buildingId: suiteModal.building_id, floorId: suiteModal.floor_id,
            wholeRate: Number(suiteModal.whole_rate),
            maxAdults: suiteModal.max_adults, maxChildren: suiteModal.max_children,
            descriptionAr: suiteModal.description_ar, descriptionEn: suiteModal.description_en,
            roomIds: suiteModal.roomIds
          })
        });
      }
      setSuiteModal(null);
      load();
    } catch (e: unknown) { setError(errMessage(e)); } finally { setSaving(false); }
  };

  const addSuiteRoom = async () => {
    if (!addChildModal || !addChildModal.roomId) return;
    setSaving(true);
    setError('');
    try {
      await apiFetch(`/api/rooms/suites/${addChildModal.suite.id}/rooms`, { method: 'POST', body: JSON.stringify({ roomId: Number(addChildModal.roomId) }) });
      setAddChildModal(null);
      load();
    } catch (e: unknown) { setError(errMessage(e)); } finally { setSaving(false); }
  };

  const removeSuiteRoom = async (suite: SuiteRow, roomId: number, roomNumber: string) => {
    const ok = window.confirm(ar ? `ستتم إزالة الغرفة #${roomNumber} من السويت "${suite.name_ar}". متابعة؟` : `Room #${roomNumber} will be removed from suite "${suite.name_en}". Continue?`);
    if (!ok) return;
    try {
      await apiFetch(`/api/rooms/suites/${suite.id}/rooms/${roomId}`, { method: 'DELETE' });
      load();
    } catch (e: unknown) { setError(errMessage(e)); }
  };

  const applyStatus = async () => {
    if (!statusModal) return;
    setSaving(true);
    setError('');
    try {
      await apiFetch(`/api/rooms/${statusModal.room.id}/status`, { method: 'PATCH', body: JSON.stringify({ status: statusModal.status, reason: statusModal.reason }) });
      setStatusModal(null);
      load();
    } catch (e: unknown) { setError(errMessage(e)); } finally { setSaving(false); }
  };

  const deactivateRoom = async (room: RoomRow) => {
    const ok = window.confirm(ar ? `سيتم إيقاف الغرفة #${room.room_number} (لن تُحذف نهائياً). متابعة؟` : `Room #${room.room_number} will be deactivated (not deleted). Continue?`);
    if (!ok) return;
    try {
      await apiFetch(`/api/rooms/${room.id}`, { method: 'DELETE' });
      load();
    } catch (e: unknown) { setError(errMessage(e)); }
  };

  const reactivateRoom = async (room: RoomRow) => {
    try {
      await apiFetch(`/api/rooms/${room.id}`, { method: 'PATCH', body: JSON.stringify({ isActive: true }) });
      load();
    } catch (e: unknown) { setError(errMessage(e)); }
  };

  const tabs: Array<{ key: Tab; label: string; icon: React.ReactNode }> = [
    { key: 'rooms', label: ar ? 'الغرف' : 'Rooms', icon: <BedDouble className="w-4 h-4" /> },
    { key: 'suites', label: ar ? 'الأجنحة المركبة' : 'Composite Suites', icon: <Home className="w-4 h-4" /> },
    { key: 'types', label: ar ? 'أنواع الغرف والأسعار' : 'Room Types & Prices', icon: <Tag className="w-4 h-4" /> },
    { key: 'buildings', label: ar ? 'المباني والطوابق' : 'Buildings & Floors', icon: <Building2 className="w-4 h-4" /> },
    { key: 'pricing', label: ar ? 'خطط الأسعار الموسمية' : 'Seasonal Rate Plans', icon: <Layers className="w-4 h-4" /> }
  ];

  const roomModalEffective = roomModal
    ? (roomModal.base_rate_override !== '' && roomModal.base_rate_override !== null
      ? Number(roomModal.base_rate_override)
      : (typeOf(roomModal.room_type_id)?.base_rate ?? 0))
    : 0;

  return (
    <div className="h-full flex flex-col gap-3 overflow-x-hidden overflow-y-auto lg:overflow-hidden">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <BedDouble className="w-5 h-5 text-amber-500" />
          <h2 className="text-lg font-extrabold">{ar ? 'إدارة الغرف والمباني والأسعار' : 'Rooms, Buildings & Rates'}</h2>
          <HelpTip text={HELP.rooms} />
        </div>
        <div className="flex gap-2">
          {tab === 'rooms' && (
            <button
              onClick={() => setRoomModal({ room_number: '', building_id: meta.buildings[0]?.id || 0, floor_id: meta.floors[0]?.id || 0, room_type_id: meta.roomTypes[0]?.id || 0, base_rate_override: '', notes: '', status: 'AVAILABLE' })}
              className="btn-primary text-xs flex items-center gap-1"
            >
              <Plus className="w-4 h-4" /> {ar ? 'إضافة غرفة' : 'Add Room'}
            </button>
          )}
          {tab === 'suites' && (
            <button
              onClick={() => setSuiteModal({ name_ar: '', name_en: '', building_id: meta.buildings[0]?.id || 0, floor_id: meta.floors[0]?.id || 0, whole_rate: '', max_adults: 4, max_children: 2, description_ar: '', description_en: '', roomIds: [] })}
              className="btn-primary text-xs flex items-center gap-1"
            >
              <Plus className="w-4 h-4" /> {ar ? 'إضافة سويت' : 'Add Suite'}
            </button>
          )}
          {tab === 'types' && (
            <button onClick={() => setTypeModal({ name_ar: '', name_en: '', base_rate: '0', max_adults: 2, max_children: 1, amenities: '', description_ar: '', description_en: '' })} className="btn-primary text-xs flex items-center gap-1">
              <Plus className="w-4 h-4" /> {ar ? 'إضافة نوع غرفة' : 'Add Room Type'}
            </button>
          )}
          {tab === 'buildings' && (
            <button onClick={() => setBuildingModal({ name_ar: '', name_en: '', code: '' })} className="btn-primary text-xs flex items-center gap-1">
              <Plus className="w-4 h-4" /> {ar ? 'إضافة مبنى' : 'Add Building'}
            </button>
          )}
          {tab === 'pricing' && (
            <button onClick={() => setPlanModal({ name_ar: '', name_en: '', meal_plan: 'RO', room_type_id: '', multiplier: '1', fixed_rate: '', start_date: '', end_date: '', is_active: true })} className="btn-primary text-xs flex items-center gap-1">
              <Plus className="w-4 h-4" /> {ar ? 'إضافة خطة سعر' : 'Add Rate Plan'}
            </button>
          )}
        </div>
      </div>

      {error && (
        <div className="p-3 rounded-xl bg-rose-50 dark:bg-rose-900/30 text-rose-700 dark:text-rose-300 text-xs font-semibold flex items-start gap-2">
          <AlertTriangle className="w-4 h-4 shrink-0" /> <span>{error}</span>
          <button onClick={() => setError('')} className="ms-auto font-bold">×</button>
        </div>
      )}
      {msg && (
        <div className="p-3 rounded-xl bg-emerald-50 dark:bg-emerald-900/30 text-emerald-700 dark:text-emerald-300 text-xs font-semibold flex items-start gap-2">
          <span>{msg}</span>
          <button onClick={() => setMsg('')} className="ms-auto font-bold">×</button>
        </div>
      )}

      {/* Stats */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-center text-xs">
        {[
          { label: ar ? 'إجمالي الغرف' : 'Total Rooms', value: stats.total, cls: 'text-slate-900 dark:text-white' },
          { label: ar ? 'متاحة' : 'Available', value: stats.available, cls: 'text-emerald-600' },
          { label: ar ? 'مشغولة' : 'Occupied', value: stats.occupied, cls: 'text-blue-600' },
          { label: ar ? 'صيانة / خارج الخدمة' : 'Maintenance / Out of Service', value: stats.maintenance, cls: 'text-rose-600' }
        ].map(s => (
          <div key={s.label} className="p-3 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800">
            <div className="text-slate-500">{s.label}</div>
            <div className={`font-extrabold text-lg ${s.cls}`}>{s.value}</div>
          </div>
        ))}
      </div>

      {/* Tabs */}
      <div className="flex gap-1.5 overflow-x-auto">
        {tabs.map(t => (
          <button
            key={t.key}
            onClick={() => setTab(t.key)}
            className={`px-3 py-2 rounded-xl text-xs font-bold flex items-center gap-1.5 shrink-0 border cursor-pointer ${tab === t.key ? 'bg-slate-900 text-white border-slate-900 dark:bg-amber-500 dark:text-slate-950' : 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-700'}`}
          >
            {t.icon} {t.label}
          </button>
        ))}
      </div>

      {/* ===== Rooms tab ===== */}
      {tab === 'rooms' && (
        <div className="flex-1 min-h-0 flex flex-col gap-3 overflow-x-hidden overflow-y-auto lg:overflow-hidden">
          <div className="flex flex-wrap gap-2 items-center text-xs">
            <input value={search} onChange={e => setSearch(e.target.value)} placeholder={ar ? 'بحث برقم الغرفة أو النوع...' : 'Search room # or type...'} className="px-2.5 py-1.5 rounded-lg border bg-white dark:bg-slate-800" />
            <select value={filterStatus} onChange={e => setFilterStatus(e.target.value)} className="px-2.5 py-1.5 rounded-lg border bg-white dark:bg-slate-800">
              <option value="">{ar ? 'كل الحالات' : 'All statuses'}</option>
              {ROOM_STATUSES.map(s => <option key={s} value={s}>{ar ? (STATUS_AR[s] || s) : s}</option>)}
            </select>
            <select value={filterBuilding} onChange={e => setFilterBuilding(e.target.value)} className="px-2.5 py-1.5 rounded-lg border bg-white dark:bg-slate-800">
              <option value="">{ar ? 'كل المباني' : 'All buildings'}</option>
              {meta.buildings.map(b => <option key={b.id} value={b.id}>{b.name_ar}</option>)}
            </select>
            <select value={filterType} onChange={e => setFilterType(e.target.value)} className="px-2.5 py-1.5 rounded-lg border bg-white dark:bg-slate-800">
              <option value="">{ar ? 'كل الأنواع' : 'All types'}</option>
              {meta.roomTypes.map(t => <option key={t.id} value={t.id}>{t.name_ar}</option>)}
            </select>
            <span className="text-slate-500 font-semibold">{ar ? `${visibleRooms.length} غرفة` : `${visibleRooms.length} rooms`}</span>
            {canManage && pageRooms.length > 0 && (
              <label className="flex items-center gap-1.5 font-bold cursor-pointer select-none">
                <input type="checkbox" checked={allPageSelected} onChange={togglePage} className="w-4 h-4 accent-amber-500 cursor-pointer" />
                {ar ? 'تحديد الكل (الظاهر)' : 'Select all (visible)'}
              </label>
            )}
          </div>

          {/* Bulk action bar — appears only when rooms are selected */}
          {canManage && selected.size > 0 && (
            <div className="flex flex-wrap items-center gap-2 p-2.5 rounded-xl bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-800 text-xs">
              <span className="font-extrabold">{ar ? `محدد: ${selected.size} غرفة` : `Selected: ${selected.size} rooms`}</span>
              <button onClick={() => setBulkModal({ action: 'status', status: 'MAINTENANCE', price: '', reason: '' })} className="px-2.5 py-1.5 rounded-lg bg-slate-900 text-white dark:bg-amber-500 dark:text-slate-950 font-bold cursor-pointer">
                {ar ? 'تغيير الحالة' : 'Change Status'}
              </button>
              <button onClick={() => setBulkModal({ action: 'price', status: 'MAINTENANCE', price: '', reason: '' })} className="px-2.5 py-1.5 rounded-lg bg-slate-900 text-white dark:bg-amber-500 dark:text-slate-950 font-bold cursor-pointer">
                {ar ? 'تغيير السعر' : 'Change Price'}
              </button>
              <button onClick={() => setBulkModal({ action: 'deactivate', status: 'MAINTENANCE', price: '', reason: '' })} className="px-2.5 py-1.5 rounded-lg border border-rose-300 text-rose-600 font-bold cursor-pointer">
                {ar ? 'إيقاف' : 'Deactivate'}
              </button>
              <button onClick={() => setSelected(new Set())} className="ms-auto font-bold text-slate-500 hover:underline cursor-pointer">
                {ar ? 'إلغاء التحديد' : 'Clear selection'}
              </button>
            </div>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-3">
            {pageRooms.map(r => (
              <div key={r.id} className={`bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 p-3.5 space-y-2 text-xs ${r.is_active ? '' : 'opacity-55'} ${selected.has(r.id) ? 'ring-2 ring-amber-400' : ''}`}>
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    {canManage && (
                      <input type="checkbox" checked={selected.has(r.id)} onChange={() => toggleRoom(r.id)} className="w-4 h-4 accent-amber-500 cursor-pointer shrink-0" aria-label={ar ? `تحديد الغرفة ${r.room_number}` : `Select room ${r.room_number}`} />
                    )}
                    <div className="font-extrabold text-base">#{r.room_number}</div>
                  </div>
                  <div className="flex items-center gap-1">
                    {r.hk_status && (
                      <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold border ${r.hk_status === 'DIRTY' ? 'bg-rose-100 text-rose-800 border-rose-200' : r.hk_status === 'CLEANING' ? 'bg-amber-100 text-amber-800 border-amber-200' : r.hk_status === 'INSPECTED' ? 'bg-sky-100 text-sky-800 border-sky-200' : 'bg-emerald-100 text-emerald-800 border-emerald-200'}`}>
                        {ar ? ({ CLEAN: 'نظيفة', DIRTY: 'متسخة', CLEANING: 'قيد التنظيف', INSPECTED: 'بانتظار الفحص', READY: 'جاهزة' } as Record<string, string>)[r.hk_status] || r.hk_status : r.hk_status}
                      </span>
                    )}
                    <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold border ${STATUS_BADGE[r.status] || ''}`}>
                      {ar ? (STATUS_AR[r.status] || r.status) : r.status}
                    </span>
                  </div>
                </div>
                <div className="text-slate-600 dark:text-slate-300 font-semibold">{ar ? r.room_type_name_ar : r.room_type_name_en}</div>
                <div className="text-[11px] text-slate-500">{r.building_name_ar} • {r.floor_name_ar}</div>
                <div className="flex items-center justify-between">
                  <span className="font-bold text-emerald-600">{fmtMoney(r.effective_rate, cur)} <span className="text-[10px] font-normal text-slate-400">{ar ? '/ ليلة' : '/ night'}</span></span>
                  {r.base_rate_override !== null && r.base_rate_override !== undefined && (
                    <span className="text-[10px] px-1.5 py-0.5 rounded bg-amber-100 text-amber-800 font-bold">{ar ? 'سعر خاص' : 'Override'}</span>
                  )}
                </div>
                {r.current_guest_info && <div className="text-[11px] text-blue-600 font-semibold truncate">{r.current_guest_info}</div>}
                {r.notes && <div className="text-[11px] text-slate-500 truncate">{r.notes}</div>}
                <div className="flex items-center gap-1.5 pt-1">
                  <button
                    onClick={() => setRoomModal({ id: r.id, room_number: r.room_number, building_id: r.building_id, floor_id: r.floor_id, room_type_id: r.room_type_id, base_rate_override: r.base_rate_override !== null && r.base_rate_override !== undefined ? String(r.base_rate_override) : '', notes: r.notes || '', status: r.status })}
                    className="flex-1 px-2 py-1.5 rounded-lg bg-slate-900 text-white dark:bg-amber-500 dark:text-slate-950 font-bold flex items-center justify-center gap-1 cursor-pointer"
                  >
                    <Pencil className="w-3.5 h-3.5" /> {ar ? 'تعديل' : 'Edit'}
                  </button>
                  <button
                    onClick={() => setStatusModal({ room: r, status: r.status, reason: '' })}
                    className="flex-1 px-2 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 font-bold cursor-pointer"
                  >
                    {ar ? 'تغيير الحالة' : 'Status'}
                  </button>
                  <button
                    onClick={() => setPhotosRoom(r)}
                    title={ar ? 'صور الغرفة — رفع وترتيب وحذف (أول صورة هي الغلاف)' : 'Room photos — upload, reorder, delete (first is the cover)'}
                    className="px-2 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 font-bold flex items-center gap-1 cursor-pointer"
                  >
                    <Camera className="w-3.5 h-3.5" />
                    <span>{ar ? 'صور' : 'Photos'}{roomPhotoCount(r.images_json) > 0 ? ` (${roomPhotoCount(r.images_json)})` : ''}</span>
                  </button>
                  {r.is_active ? (
                    <button onClick={() => deactivateRoom(r)} title={ar ? 'إيقاف الغرفة' : 'Deactivate room'} className="px-2 py-1.5 rounded-lg border border-rose-200 text-rose-600 cursor-pointer">
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  ) : (
                    <button onClick={() => reactivateRoom(r)} title={ar ? 'إعادة تفعيل' : 'Reactivate'} className="px-2 py-1.5 rounded-lg border border-emerald-200 text-emerald-600 cursor-pointer">
                      <RotateCcw className="w-3.5 h-3.5" />
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>
          {visibleRooms.length === 0 && <div className="p-8 text-center text-xs text-slate-500 border border-dashed rounded-xl">{ar ? 'لا توجد غرف مطابقة للبحث' : 'No rooms match the filters'}</div>}
          <Pagination page={roomsPager.page} totalPages={roomsPager.totalPages} onPage={roomsPager.setPage} total={visibleRooms.length} perPage={roomsPerPage} lang={lang} />
        </div>
      )}

      {/* ===== Composite suites tab ===== */}
      {tab === 'suites' && (
        <div className="space-y-3">
          <p className="text-[11px] text-slate-500">
            {ar
              ? 'السويت المركب: وحدة أب تضم غرفتين أو أكثر. كل غرفة بسعرها الخاص وتُحجز منفردة إذا كانت فاضية، والسويت الكامل بسعره الخاص ولا يُحجز إلا إذا كانت كل غرفه فاضية في نفس التواريخ. لو غرفة واحدة محجوزة، باقي الغرف تتحجز منفردة عادي لكن السويت الكامل يتقفل. تغيير سعر السويت يطبَّق على الحجوزات الجديدة فقط.'
              : 'A composite suite is a parent unit of 2+ rooms. Each room has its own price and is bookable individually when free; the whole suite has its own price and is bookable only when every child room is free for the dates. If one room is booked, the others stay bookable individually but the whole suite closes. Price changes apply to new bookings only.'}
          </p>
          {suites.length === 0 && <div className="p-8 text-center text-xs text-slate-500 border border-dashed rounded-xl">{ar ? 'لا توجد أجنحة مركبة بعد — أنشئ سويت من الزر أعلاه' : 'No composite suites yet — create one from the button above'}</div>}
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
            {suites.map(s => {
              const roomsSum = s.children.reduce((acc, c) => acc + (c.effective_rate || 0), 0);
              return (
                <div key={s.id} className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 p-4 space-y-3 text-xs">
                  <div className="flex items-start justify-between gap-2">
                    <div>
                      <div className="flex items-center gap-2">
                        <Home className="w-4 h-4 text-violet-500" />
                        <span className="font-extrabold text-base">{ar ? s.name_ar : s.name_en}</span>
                        <span className="text-[10px] px-1.5 py-0.5 rounded bg-slate-100 dark:bg-slate-800 text-slate-500 font-bold">{s.code}</span>
                      </div>
                      <div className="text-slate-500 mt-0.5">{s.building_name_ar || ''} {s.floor_name_ar ? `• ${s.floor_name_ar}` : ''} • {ar ? `السعة: ${s.max_adults} بالغ، ${s.max_children} طفل` : `Capacity: ${s.max_adults} adults, ${s.max_children} children`}</div>
                      {s.description_ar && <div className="text-slate-500 mt-0.5">{ar ? s.description_ar : (s.description_en || s.description_ar)}</div>}
                    </div>
                    <span className={`shrink-0 px-2 py-0.5 rounded-full text-[10px] font-bold border ${SUITE_STATUS_CLS[s.status]}`}>
                      {ar ? (SUITE_STATUS_AR[s.status] || s.status) : s.status}
                    </span>
                  </div>

                  <div className="grid grid-cols-2 gap-2">
                    <div className="p-2.5 rounded-lg bg-violet-50 dark:bg-violet-900/30 text-center">
                      <div className="text-slate-500 text-[11px]">{ar ? 'سعر السويت الكامل / ليلة' : 'Whole Suite / Night'}</div>
                      <div className="font-extrabold text-base text-violet-700 dark:text-violet-300">{fmtMoney(s.whole_rate, cur)}</div>
                    </div>
                    <div className="p-2.5 rounded-lg bg-slate-50 dark:bg-slate-800/60 text-center">
                      <div className="text-slate-500 text-[11px]">{ar ? 'مجموع أسعار الغرف / ليلة' : 'Sum of Room Prices / Night'}</div>
                      <div className="font-extrabold text-base">{fmtMoney(roomsSum, cur)}</div>
                      <div className="text-[10px] text-emerald-600 font-bold">{ar ? `وفّر ${fmtMoney(Math.max(roomsSum - s.whole_rate, 0), cur)} بالحجز الكامل` : `Save ${fmtMoney(Math.max(roomsSum - s.whole_rate, 0), cur)} booking whole`}</div>
                    </div>
                  </div>

                  <div className="space-y-1.5">
                    {s.children.map(c => (
                      <div key={c.room_id} className="flex items-center justify-between gap-2 p-2 rounded-lg border border-slate-200 dark:border-slate-700">
                        <div className="flex items-center gap-2 min-w-0">
                          <span className="font-extrabold">#{c.room_number}</span>
                          <span className="text-slate-500 truncate">{ar ? c.room_type_name_ar : c.room_type_name_en}</span>
                          <span className="text-[10px] px-1.5 py-0.5 rounded bg-slate-100 dark:bg-slate-800 text-slate-500 font-bold">{ar ? (BATHROOM_AR[c.bathroom_type] || c.bathroom_type) : c.bathroom_type}</span>
                        </div>
                        <div className="flex items-center gap-2 shrink-0">
                          <span className="font-bold text-emerald-600">{fmtMoney(c.effective_rate, cur)} <span className="text-[10px] font-normal text-slate-400">{ar ? '/ ليلة' : '/ night'}</span></span>
                          <span className={`text-[10px] px-1.5 py-0.5 rounded-full font-bold ${c.status === 'AVAILABLE' ? 'bg-emerald-100 text-emerald-800' : 'bg-amber-100 text-amber-800'}`}>{ar ? (STATUS_AR[c.status] || c.status) : c.status}</span>
                          <button
                            onClick={() => removeSuiteRoom(s, c.room_id, c.room_number)}
                            title={ar ? 'إزالة الغرفة من السويت' : 'Remove room from suite'}
                            className="px-1.5 py-1 rounded border border-rose-200 text-rose-600 cursor-pointer"
                          >
                            <X className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                  {s.blockedRooms.length > 0 && (
                    <p className="text-[11px] text-amber-600 dark:text-amber-400 font-semibold">
                      {ar ? `غرف محجوزة في الفترة الحالية: ${s.blockedRooms.join('، ')} — السويت الكامل غير متاح، لكن باقي الغرف تُحجز منفردة.` : `Booked in the current period: ${s.blockedRooms.join(', ')} — the whole suite is unavailable, but the other rooms can be booked individually.`}
                    </p>
                  )}

                  <div className="flex gap-2">
                    <button
                      onClick={() => setSuiteModal({ id: s.id, name_ar: s.name_ar, name_en: s.name_en, building_id: s.building_id || meta.buildings[0]?.id || 0, floor_id: s.floor_id || meta.floors[0]?.id || 0, whole_rate: String(s.whole_rate), max_adults: s.max_adults, max_children: s.max_children, description_ar: s.description_ar || '', description_en: s.description_en || '', roomIds: s.children.map(c => c.room_id) })}
                      className="flex-1 px-2 py-1.5 rounded-lg bg-slate-900 text-white dark:bg-amber-500 dark:text-slate-950 font-bold flex items-center justify-center gap-1 cursor-pointer"
                    >
                      <Pencil className="w-3.5 h-3.5" /> {ar ? 'تعديل السويت والسعر' : 'Edit Suite & Price'}
                    </button>
                    <button
                      onClick={() => setAddChildModal({ suite: s, roomId: freeRoomsForSuite[0] ? String(freeRoomsForSuite[0].id) : '' })}
                      className="flex-1 px-2 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 font-bold cursor-pointer"
                    >
                      + {ar ? 'إضافة غرفة' : 'Add Room'}
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* ===== Room types tab ===== */}
      {tab === 'types' && (
        <div className="space-y-3">
          <p className="text-[11px] text-slate-500">{ar ? 'تعديل السعر الأساسي لأي نوع يطبَّق على الحجوزات الجديدة فقط، ولا يغيّر سعر أي حجز أو دفعة سابقة.' : 'Changing a type base rate applies to new bookings only — it never changes an old booking or payment.'}</p>
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
            {meta.roomTypes.map(t => {
              const amenities: string[] = (() => { try { return JSON.parse(t.amenities_json || '[]'); } catch { return []; } })();
              return (
                <div key={t.id} className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 p-3.5 space-y-2 text-xs">
                  <div className="flex items-center justify-between">
                    <div className="font-extrabold text-base">{ar ? t.name_ar : t.name_en}</div>
                    <span className="text-[10px] px-1.5 py-0.5 rounded bg-slate-100 dark:bg-slate-800 text-slate-500 font-bold">{t.code}</span>
                  </div>
                  <div className="font-bold text-emerald-600 text-sm">{fmtMoney(t.base_rate, cur)} <span className="text-[10px] font-normal text-slate-400">{ar ? '/ ليلة' : '/ night'}</span></div>
                  <div className="text-slate-500">{ar ? `السعة: ${t.max_adults} بالغ، ${t.max_children} طفل` : `Capacity: ${t.max_adults} adults, ${t.max_children} children`} • {ar ? `${t.rooms_count ?? 0} غرفة` : `${t.rooms_count ?? 0} rooms`}</div>
                  {amenities.length > 0 && <div className="flex flex-wrap gap-1">{amenities.map((a, i) => <span key={i} className="px-1.5 py-0.5 rounded bg-blue-50 dark:bg-blue-900/30 text-blue-700 dark:text-blue-300 text-[10px] font-semibold">{a}</span>)}</div>}
                  {t.description_ar && <div className="text-slate-500">{ar ? t.description_ar : (t.description_en || t.description_ar)}</div>}
                  <button
                    onClick={() => setTypeModal({ id: t.id, name_ar: t.name_ar, name_en: t.name_en, base_rate: String(t.base_rate), max_adults: t.max_adults, max_children: t.max_children, amenities: amenities.join(', '), description_ar: t.description_ar || '', description_en: t.description_en || '' })}
                    className="w-full px-2 py-1.5 rounded-lg bg-slate-900 text-white dark:bg-amber-500 dark:text-slate-950 font-bold flex items-center justify-center gap-1 cursor-pointer"
                  >
                    <Pencil className="w-3.5 h-3.5" /> {ar ? 'تعديل النوع والسعر' : 'Edit Type & Price'}
                  </button>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* ===== Buildings & floors tab ===== */}
      {tab === 'buildings' && (
        <div className="space-y-3">
          {meta.buildings.map(b => (
            <div key={b.id} className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 p-4 space-y-3 text-xs">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <Building2 className="w-4 h-4 text-amber-500" />
                  <span className="font-extrabold text-base">{ar ? b.name_ar : b.name_en}</span>
                  <span className="text-[10px] px-1.5 py-0.5 rounded bg-slate-100 dark:bg-slate-800 text-slate-500 font-bold">{b.code}</span>
                  <span className="text-slate-500">{ar ? `${meta.floors.filter(f => f.building_id === b.id).length} طابق` : `${meta.floors.filter(f => f.building_id === b.id).length} floors`} • {ar ? `${rooms.filter(r => r.building_id === b.id).length} غرفة` : `${rooms.filter(r => r.building_id === b.id).length} rooms`}</span>
                </div>
                <div className="flex gap-1.5">
                  <button onClick={() => setFloorModal({ building_id: b.id, floor_number: String((meta.floors.filter(f => f.building_id === b.id).length || 0) + 1), name_ar: '', name_en: '' })} className="px-2 py-1.5 rounded-lg border font-bold cursor-pointer">+ {ar ? 'طابق' : 'Floor'}</button>
                  <button onClick={() => setBuildingModal({ id: b.id, name_ar: b.name_ar, name_en: b.name_en, code: b.code })} className="px-2 py-1.5 rounded-lg border font-bold flex items-center gap-1 cursor-pointer"><Pencil className="w-3.5 h-3.5" /> {ar ? 'تعديل' : 'Edit'}</button>
                </div>
              </div>
              <div className="flex flex-wrap gap-1.5">
                {meta.floors.filter(f => f.building_id === b.id).map(f => (
                  <button
                    key={f.id}
                    onClick={() => setFloorModal({ id: f.id, building_id: b.id, floor_number: String(f.floor_number), name_ar: f.name_ar, name_en: f.name_en })}
                    className="px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 hover:border-amber-400 font-semibold cursor-pointer"
                    title={ar ? 'اضغط لتعديل الطابق' : 'Click to edit floor'}
                  >
                    {ar ? f.name_ar : f.name_en} <span className="text-slate-400">({ar ? `${rooms.filter(r => r.floor_id === f.id).length} غرفة` : `${rooms.filter(r => r.floor_id === f.id).length} rooms`})</span>
                  </button>
                ))}
                {meta.floors.filter(f => f.building_id === b.id).length === 0 && <span className="text-slate-400">{ar ? 'لا توجد طوابق بعد' : 'No floors yet'}</span>}
              </div>
            </div>
          ))}
        </div>
      )}

      {/* ===== Pricing (rate plans) tab ===== */}
      {tab === 'pricing' && (
        <div className="space-y-3">
          <p className="text-[11px] text-slate-500">
            {ar
              ? 'خطط الأسعار الموسمية: خطة بتواريخ محددة وسعر ثابت أو معامل تتغلب على السعر الأساسي للنوع في تلك الفترة فقط. تعديل أي خطة يطبَّق على الحجوزات الجديدة فقط.'
              : 'Seasonal rate plans: a plan with dates and a fixed rate or multiplier overrides the type base rate for that period only. Editing a plan affects new bookings only.'}
          </p>
          <div className="space-y-2">
            {meta.ratePlans.map(p => (
              <div key={p.id} className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 p-3.5 flex flex-wrap items-center justify-between gap-2 text-xs">
                <div>
                  <div className="font-extrabold text-sm">{ar ? p.name_ar : p.name_en} <span className="text-[10px] px-1.5 py-0.5 rounded bg-slate-100 dark:bg-slate-800 text-slate-500">{p.code} • {p.meal_plan}</span></div>
                  <div className="text-slate-500 mt-0.5">
                    {p.room_type_id ? (ar ? meta.roomTypes.find(t => t.id === p.room_type_id)?.name_ar : meta.roomTypes.find(t => t.id === p.room_type_id)?.name_en) : (ar ? 'كل الأنواع' : 'All types')}
                    {' • '}
                    {p.fixed_rate !== null && p.fixed_rate !== undefined ? `${ar ? 'سعر ثابت' : 'Fixed'} ${fmtMoney(p.fixed_rate, cur)}` : `${ar ? 'معامل' : 'Multiplier'} ×${p.multiplier}`}
                    {' • '}
                    {p.start_date ? `${p.start_date} → ${p.end_date || '—'}` : (ar ? 'طوال العام' : 'All year')}
                  </div>
                </div>
                <div className="flex items-center gap-2">
                  <span className={`text-[10px] px-2 py-0.5 rounded-full font-bold ${p.is_active ? 'bg-emerald-100 text-emerald-800' : 'bg-slate-200 text-slate-600'}`}>{p.is_active ? (ar ? 'مفعّلة' : 'Active') : (ar ? 'متوقفة' : 'Inactive')}</span>
                  <button
                    onClick={() => setPlanModal({ id: p.id, name_ar: p.name_ar, name_en: p.name_en, meal_plan: p.meal_plan, room_type_id: p.room_type_id ? String(p.room_type_id) : '', multiplier: String(p.multiplier), fixed_rate: p.fixed_rate !== null && p.fixed_rate !== undefined ? String(p.fixed_rate) : '', start_date: p.start_date || '', end_date: p.end_date || '', is_active: Boolean(p.is_active) })}
                    className="px-2.5 py-1.5 rounded-lg bg-slate-900 text-white dark:bg-amber-500 dark:text-slate-950 font-bold flex items-center gap-1 cursor-pointer"
                  >
                    <Pencil className="w-3.5 h-3.5" /> {ar ? 'تعديل' : 'Edit'}
                  </button>
                </div>
              </div>
            ))}
            {meta.ratePlans.length === 0 && <div className="p-8 text-center text-xs text-slate-500 border border-dashed rounded-xl">{ar ? 'لا توجد خطط أسعار بعد — أضف خطة موسمية من الزر أعلاه' : 'No rate plans yet — add a seasonal plan from the button above'}</div>}
          </div>
        </div>
      )}

      {/* ===== Popups ===== */}
      {bulkModal && (
        <ModalShell
          title={bulkModal.action === 'status'
            ? (ar ? `تغيير حالة ${selected.size} غرفة` : `Change status of ${selected.size} rooms`)
            : bulkModal.action === 'price'
              ? (ar ? `تغيير سعر ${selected.size} غرفة` : `Change price of ${selected.size} rooms`)
              : (ar ? `إيقاف ${selected.size} غرفة` : `Deactivate ${selected.size} rooms`)}
          onClose={() => setBulkModal(null)}
        >
          <div className="text-[11px] text-slate-500 font-semibold">
            {ar
              ? `الغرف: ${selectedRooms.slice(0, 12).map(r => `#${r.room_number}`).join('، ')}${selectedRooms.length > 12 ? ` و ${selectedRooms.length - 12} أخرى` : ''}`
              : `Rooms: ${selectedRooms.slice(0, 12).map(r => `#${r.room_number}`).join(', ')}${selectedRooms.length > 12 ? ` + ${selectedRooms.length - 12} more` : ''}`}
          </div>
          {bulkModal.action === 'status' && (
            <>
              <div>
                <label className="label">{ar ? 'الحالة الجديدة' : 'New status'}</label>
                <select value={bulkModal.status} onChange={e => setBulkModal({ ...bulkModal, status: e.target.value })} className="input">
                  {ROOM_STATUSES.map(s => <option key={s} value={s}>{ar ? (STATUS_AR[s] || s) : s}</option>)}
                </select>
              </div>
              <div>
                <label className="label">{ar ? 'السبب (اختياري — يظهر في سجل حالة الغرفة)' : 'Reason (optional — shown in the room status history)'}</label>
                <input value={bulkModal.reason} onChange={e => setBulkModal({ ...bulkModal, reason: e.target.value })} className="input" placeholder={ar ? 'مثال: صيانة دورية' : 'e.g. Scheduled maintenance'} />
              </div>
            </>
          )}
          {bulkModal.action === 'price' && (
            <div>
              <label className="label">{ar ? `السعر الخاص الجديد / ليلة (${cur}) — فارغ = عودة للسعر الأساسي للنوع` : `New special price / night (${cur}) — empty = back to the type base rate`}</label>
              <input type="number" min={0} step="0.01" value={bulkModal.price} onChange={e => setBulkModal({ ...bulkModal, price: e.target.value })} className="input font-bold" placeholder="0.00" />
              <div className="text-[11px] text-slate-500 mt-1">{ar ? 'يطبَّق على الحجوزات الجديدة فقط — لا يغيّر سعر أي حجز أو دفعة سابقة.' : 'Applies to new bookings only — it never changes an old booking or payment.'}</div>
            </div>
          )}
          {bulkModal.action === 'deactivate' && (
            <div className="p-3 rounded-xl bg-rose-50 dark:bg-rose-900/30 text-rose-700 dark:text-rose-300 font-semibold flex items-start gap-2">
              <AlertTriangle className="w-4 h-4 shrink-0" />
              <span>{ar ? 'سيتم إيقاف الغرف المحددة (إيقاف وليس حذفاً نهائياً) — ويمكن إعادة تفعيلها لاحقاً. إن كانت أي غرفة منها لديها حجوزات نشطة، يُرفض الإجراء كله ولا يتغيّر شيء.' : 'The selected rooms will be deactivated (not deleted) — they can be reactivated later. If any of them has active stays, the whole action is rejected and nothing changes.'}</span>
            </div>
          )}
          <div className="flex justify-end gap-2 pt-1">
            <button onClick={() => setBulkModal(null)} className="btn-secondary text-xs">{ar ? 'إلغاء' : 'Cancel'}</button>
            <button onClick={submitBulk} disabled={saving} className="btn-primary text-xs disabled:opacity-40">
              {saving ? '…' : (ar ? `تأكيد — تطبيق على ${selected.size} غرفة` : `Confirm — apply to ${selected.size} rooms`)}
            </button>
          </div>
        </ModalShell>
      )}

      {suiteModal && (
        <ModalShell title={suiteModal.id ? (ar ? `تعديل السويت: ${suiteModal.name_ar}` : `Edit Suite: ${suiteModal.name_en}`) : (ar ? 'إضافة سويت مركب جديد' : 'Add New Composite Suite')} onClose={() => setSuiteModal(null)}>
          <div className="grid grid-cols-2 gap-3">
            <div><label className="label">{ar ? 'الاسم (عربي) *' : 'Name (Arabic) *'}</label><input value={suiteModal.name_ar} onChange={e => setSuiteModal({ ...suiteModal, name_ar: e.target.value })} className="input" /></div>
            <div><label className="label">{ar ? 'الاسم (إنجليزي) *' : 'Name (English) *'}</label><input value={suiteModal.name_en} onChange={e => setSuiteModal({ ...suiteModal, name_en: e.target.value })} className="input" dir="ltr" /></div>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="label">{ar ? 'المبنى' : 'Building'}</label>
              <select value={suiteModal.building_id} onChange={e => { const bid = Number(e.target.value); const firstFloor = floorsFor(bid)[0]; setSuiteModal({ ...suiteModal, building_id: bid, floor_id: firstFloor ? firstFloor.id : suiteModal.floor_id }); }} className="input">
                {meta.buildings.map(b => <option key={b.id} value={b.id}>{b.name_ar}</option>)}
              </select>
            </div>
            <div>
              <label className="label">{ar ? 'الطابق' : 'Floor'}</label>
              <select value={suiteModal.floor_id} onChange={e => setSuiteModal({ ...suiteModal, floor_id: Number(e.target.value) })} className="input">
                {floorsFor(suiteModal.building_id).map(f => <option key={f.id} value={f.id}>{f.name_ar}</option>)}
              </select>
            </div>
          </div>
          <div className="grid grid-cols-3 gap-3">
            <div>
              <label className="label">{ar ? 'سعر السويت الكامل / ليلة *' : 'Whole Suite Price / Night *'}</label>
              <input type="number" step="0.01" min={0} value={suiteModal.whole_rate} onChange={e => setSuiteModal({ ...suiteModal, whole_rate: e.target.value })} className="input" />
            </div>
            <div>
              <label className="label">{ar ? 'بالغين (حد أقصى)' : 'Max Adults'}</label>
              <input type="number" min={1} value={suiteModal.max_adults} onChange={e => setSuiteModal({ ...suiteModal, max_adults: Number(e.target.value) })} className="input" />
            </div>
            <div>
              <label className="label">{ar ? 'أطفال (حد أقصى)' : 'Max Children'}</label>
              <input type="number" min={0} value={suiteModal.max_children} onChange={e => setSuiteModal({ ...suiteModal, max_children: Number(e.target.value) })} className="input" />
            </div>
          </div>
          <div>
            <label className="label">{ar ? 'وصف (عربي)' : 'Description (Arabic)'}</label>
            <input value={suiteModal.description_ar} onChange={e => setSuiteModal({ ...suiteModal, description_ar: e.target.value })} className="input" />
          </div>
          {!suiteModal.id && (
            <div>
              <label className="label">{ar ? 'غرف السويت (اختر غرفتين على الأقل — الغرف غير المنتمية لسويت آخر)' : 'Suite Rooms (pick at least 2 — rooms not in another suite)'}</label>
              <div className="grid grid-cols-2 gap-1.5 max-h-44 overflow-y-auto border border-slate-200 dark:border-slate-700 rounded-xl p-2">
                {freeRoomsForSuite.map(r => {
                  const picked = suiteModal.roomIds.includes(r.id);
                  return (
                    <button
                      key={r.id}
                      type="button"
                      onClick={() => setSuiteModal({ ...suiteModal, roomIds: picked ? suiteModal.roomIds.filter(x => x !== r.id) : [...suiteModal.roomIds, r.id] })}
                      className={`px-2.5 py-1.5 rounded-lg border text-start cursor-pointer text-[11px] font-semibold ${picked ? 'bg-violet-600 text-white border-violet-600' : 'border-slate-200 dark:border-slate-700'}`}
                    >
                      #{r.room_number} • {ar ? r.room_type_name_ar : r.room_type_name_en} • {fmtMoney(r.effective_rate, cur)}
                    </button>
                  );
                })}
                {freeRoomsForSuite.length === 0 && <span className="text-slate-400 text-[11px]">{ar ? 'لا توجد غرف حرة غير منتمية لسويت — أضف غرفة جديدة أولاً' : 'No free rooms outside a suite — add a room first'}</span>}
              </div>
              {suiteModal.roomIds.length > 0 && (
                <p className="text-[11px] text-slate-500 mt-1">
                  {ar
                    ? `مجموع أسعار الغرف المختارة: ${fmtMoney(freeRoomsForSuite.filter(r => suiteModal.roomIds.includes(r.id)).reduce((a, r) => a + (r.effective_rate || 0), 0), cur)} / ليلة — سعر السويت الكامل عادة أقل من المجموع لتشجيع الحجز الكامل.`
                    : `Sum of selected room prices: ${fmtMoney(freeRoomsForSuite.filter(r => suiteModal.roomIds.includes(r.id)).reduce((a, r) => a + (r.effective_rate || 0), 0), cur)} / night — the whole-suite price is usually below the sum to encourage whole bookings.`}
                </p>
              )}
            </div>
          )}
          {suiteModal.id && <p className="text-[11px] text-amber-600 dark:text-amber-400 font-semibold">{ar ? 'تغيير سعر السويت الكامل يطبَّق على الحجوزات الجديدة فقط، ولا يغيّر أي حجز أو دفعة سابقة. لإضافة أو إزالة غرف استخدم أزرار بطاقة السويت.' : 'Changing the whole-suite price applies to new bookings only — it never changes an old booking or payment. Add or remove rooms from the suite card buttons.'}</p>}
          <div className="flex justify-end gap-2 pt-1">
            <button onClick={() => setSuiteModal(null)} className="btn-secondary">{ar ? 'إلغاء' : 'Cancel'}</button>
            <button onClick={saveSuite} disabled={saving} className="btn-primary">{saving ? (ar ? 'جاري الحفظ...' : 'Saving...') : (ar ? 'حفظ' : 'Save')}</button>
          </div>
        </ModalShell>
      )}

      {addChildModal && (
        <ModalShell title={ar ? `إضافة غرفة إلى السويت: ${addChildModal.suite.name_ar}` : `Add Room to Suite: ${addChildModal.suite.name_en}`} onClose={() => setAddChildModal(null)}>
          <div>
            <label className="label">{ar ? 'اختر غرفة حرة (غير منتمية لسويت آخر)' : 'Pick a free room (not in another suite)'}</label>
            <select value={addChildModal.roomId} onChange={e => setAddChildModal({ ...addChildModal, roomId: e.target.value })} className="input">
              {freeRoomsForSuite.map(r => <option key={r.id} value={r.id}>#{r.room_number} • {ar ? r.room_type_name_ar : r.room_type_name_en} • {fmtMoney(r.effective_rate, cur)} / {ar ? 'ليلة' : 'night'}</option>)}
            </select>
            {freeRoomsForSuite.length === 0 && <p className="text-[11px] text-slate-500 mt-1">{ar ? 'لا توجد غرف حرة — أضف غرفة جديدة أولاً من تبويب الغرف.' : 'No free rooms — add a new room first from the Rooms tab.'}</p>}
          </div>
          <p className="text-[11px] text-slate-500">{ar ? 'الغرفة المضافة تحتفظ بسعرها الخاص وتُحجز منفردة، وتدخل في حساب توافر السويت الكامل.' : 'The added room keeps its own price, stays bookable individually, and counts toward whole-suite availability.'}</p>
          <div className="flex justify-end gap-2 pt-1">
            <button onClick={() => setAddChildModal(null)} className="btn-secondary">{ar ? 'إلغاء' : 'Cancel'}</button>
            <button onClick={addSuiteRoom} disabled={saving || !addChildModal.roomId} className="btn-primary">{saving ? (ar ? 'جاري الحفظ...' : 'Saving...') : (ar ? 'إضافة' : 'Add')}</button>
          </div>
        </ModalShell>
      )}

      {roomModal && (
        <ModalShell title={roomModal.id ? (ar ? `تعديل الغرفة #${roomModal.room_number}` : `Edit Room #${roomModal.room_number}`) : (ar ? 'إضافة غرفة جديدة' : 'Add New Room')} onClose={() => setRoomModal(null)}>
          <div>
            <label className="label">{ar ? 'رقم الغرفة *' : 'Room Number *'}</label>
            <input value={roomModal.room_number} onChange={e => setRoomModal({ ...roomModal, room_number: e.target.value })} className="input" dir="ltr" />
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="label">{ar ? 'المبنى' : 'Building'}</label>
              <select value={roomModal.building_id} onChange={e => { const bid = Number(e.target.value); const firstFloor = floorsFor(bid)[0]; setRoomModal({ ...roomModal, building_id: bid, floor_id: firstFloor ? firstFloor.id : roomModal.floor_id }); }} className="input">
                {meta.buildings.map(b => <option key={b.id} value={b.id}>{b.name_ar}</option>)}
              </select>
            </div>
            <div>
              <label className="label">{ar ? 'الطابق' : 'Floor'}</label>
              <select value={roomModal.floor_id} onChange={e => setRoomModal({ ...roomModal, floor_id: Number(e.target.value) })} className="input">
                {floorsFor(roomModal.building_id).map(f => <option key={f.id} value={f.id}>{f.name_ar}</option>)}
              </select>
            </div>
          </div>
          <div>
            <label className="label">{ar ? 'نوع الغرفة' : 'Room Type'}</label>
            <select value={roomModal.room_type_id} onChange={e => setRoomModal({ ...roomModal, room_type_id: Number(e.target.value) })} className="input">
              {meta.roomTypes.map(t => <option key={t.id} value={t.id}>{t.name_ar} ({fmtMoney(t.base_rate, cur)})</option>)}
            </select>
          </div>
          <div>
            <label className="label">{ar ? 'نوع الحمام' : 'Bathroom Type'}</label>
            <select
              value={(rooms.find(r => r.id === roomModal.id) as unknown as { bathroom_type?: string } | undefined)?.bathroom_type || 'PRIVATE'}
              onChange={async e => {
                if (!roomModal.id) return;
                try {
                  await apiFetch(`/api/rooms/${roomModal.id}`, { method: 'PATCH', body: JSON.stringify({ bathroomType: e.target.value }) });
                  load();
                } catch (err: unknown) { setError(errMessage(err)); }
              }}
              className="input"
              disabled={!roomModal.id}
            >
              <option value="PRIVATE">{ar ? 'حمام خاص (داخل الغرفة)' : 'Private (inside the room)'}</option>
              <option value="SHARED">{ar ? 'حمام مشترك' : 'Shared bathroom'}</option>
              <option value="EXTERNAL">{ar ? 'حمام خارجي (خارج الغرفة)' : 'External bathroom (outside the room)'}</option>
            </select>
            {!roomModal.id && <p className="text-[11px] text-slate-500 mt-1">{ar ? 'الغرف الجديدة تبدأ بحمام خاص — عدّل نوع الحمام بعد إنشاء الغرفة.' : 'New rooms start with a private bathroom — change the type after creating the room.'}</p>}
          </div>
          <div>
            <label className="label">{ar ? 'سعر خاص للغرفة (اختياري — اتركه فارغاً لاستخدام سعر النوع)' : 'Room Price Override (optional — leave empty to use the type price)'}</label>
            <input type="number" step="0.01" min={0} value={roomModal.base_rate_override} onChange={e => setRoomModal({ ...roomModal, base_rate_override: e.target.value })} className="input" placeholder={ar ? 'سعر النوع' : 'Type price'} />
            <p className="text-[11px] text-slate-500 mt-1">
              {ar ? `السعر الفعلي الحالي: ${fmtMoney(roomModalEffective, cur)} / ليلة` : `Current effective price: ${fmtMoney(roomModalEffective, cur)} / night`}
              {roomModal.id && (ar ? ' — تغيير السعر يطبَّق على الحجوزات الجديدة فقط.' : ' — price changes apply to new bookings only.')}
            </p>
          </div>
          {roomModal.id && (
            <div>
              <label className="label">{ar ? 'الحالة' : 'Status'}</label>
              <select value={roomModal.status} onChange={e => setRoomModal({ ...roomModal, status: e.target.value })} className="input">
                {ROOM_STATUSES.map(s => <option key={s} value={s}>{ar ? (STATUS_AR[s] || s) : s}</option>)}
              </select>
            </div>
          )}
          <div>
            <label className="label">{ar ? 'ملاحظات' : 'Notes'}</label>
            <input value={roomModal.notes} onChange={e => setRoomModal({ ...roomModal, notes: e.target.value })} className="input" />
          </div>
          <div className="flex justify-end gap-2 pt-1">
            <button onClick={() => setRoomModal(null)} className="btn-secondary">{ar ? 'إلغاء' : 'Cancel'}</button>
            <button onClick={saveRoom} disabled={saving} className="btn-primary">{saving ? (ar ? 'جاري الحفظ...' : 'Saving...') : (ar ? 'حفظ' : 'Save')}</button>
          </div>
        </ModalShell>
      )}

      {typeModal && (
        <ModalShell title={typeModal.id ? (ar ? 'تعديل نوع الغرفة' : 'Edit Room Type') : (ar ? 'إضافة نوع غرفة' : 'Add Room Type')} onClose={() => setTypeModal(null)}>
          <div className="grid grid-cols-2 gap-3">
            <div><label className="label">{ar ? 'الاسم (عربي) *' : 'Name (Arabic) *'}</label><input value={typeModal.name_ar} onChange={e => setTypeModal({ ...typeModal, name_ar: e.target.value })} className="input" /></div>
            <div><label className="label">{ar ? 'الاسم (إنجليزي) *' : 'Name (English) *'}</label><input value={typeModal.name_en} onChange={e => setTypeModal({ ...typeModal, name_en: e.target.value })} className="input" dir="ltr" /></div>
          </div>
          <div className="grid grid-cols-3 gap-3">
            <div><label className="label">{ar ? 'السعر الأساسي / ليلة' : 'Base Rate / Night'}</label><input type="number" step="0.01" min={0} value={typeModal.base_rate} onChange={e => setTypeModal({ ...typeModal, base_rate: e.target.value })} className="input" /></div>
            <div><label className="label">{ar ? 'بالغين (حد أقصى)' : 'Max Adults'}</label><input type="number" min={1} value={typeModal.max_adults} onChange={e => setTypeModal({ ...typeModal, max_adults: Number(e.target.value) })} className="input" /></div>
            <div><label className="label">{ar ? 'أطفال (حد أقصى)' : 'Max Children'}</label><input type="number" min={0} value={typeModal.max_children} onChange={e => setTypeModal({ ...typeModal, max_children: Number(e.target.value) })} className="input" /></div>
          </div>
          <div>
            <label className="label">{ar ? 'المرافق (مفصولة بفاصلة)' : 'Amenities (comma separated)'}</label>
            <input value={typeModal.amenities} onChange={e => setTypeModal({ ...typeModal, amenities: e.target.value })} className="input" placeholder={ar ? 'واي فاي، تكييف، إطلالة بحر...' : 'WiFi, AC, sea view...'} />
          </div>
          <div>
            <label className="label">{ar ? 'وصف (عربي)' : 'Description (Arabic)'}</label>
            <input value={typeModal.description_ar} onChange={e => setTypeModal({ ...typeModal, description_ar: e.target.value })} className="input" />
          </div>
          <div>
            <label className="label">{ar ? 'وصف (إنجليزي)' : 'Description (English)'}</label>
            <input value={typeModal.description_en} onChange={e => setTypeModal({ ...typeModal, description_en: e.target.value })} className="input" dir="ltr" />
          </div>
          {typeModal.id && <p className="text-[11px] text-amber-600 dark:text-amber-400 font-semibold">{ar ? 'تغيير السعر الأساسي يطبَّق على الحجوزات الجديدة فقط، ولا يغيّر أي حجز أو دفعة سابقة.' : 'Changing the base rate applies to new bookings only — it never changes an old booking or payment.'}</p>}
          <div className="flex justify-end gap-2 pt-1">
            <button onClick={() => setTypeModal(null)} className="btn-secondary">{ar ? 'إلغاء' : 'Cancel'}</button>
            <button onClick={saveType} disabled={saving} className="btn-primary">{saving ? (ar ? 'جاري الحفظ...' : 'Saving...') : (ar ? 'حفظ' : 'Save')}</button>
          </div>
        </ModalShell>
      )}

      {buildingModal && (
        <ModalShell title={buildingModal.id ? (ar ? 'تعديل المبنى' : 'Edit Building') : (ar ? 'إضافة مبنى' : 'Add Building')} onClose={() => setBuildingModal(null)}>
          <div className="grid grid-cols-2 gap-3">
            <div><label className="label">{ar ? 'الاسم (عربي) *' : 'Name (Arabic) *'}</label><input value={buildingModal.name_ar} onChange={e => setBuildingModal({ ...buildingModal, name_ar: e.target.value })} className="input" /></div>
            <div><label className="label">{ar ? 'الاسم (إنجليزي) *' : 'Name (English) *'}</label><input value={buildingModal.name_en} onChange={e => setBuildingModal({ ...buildingModal, name_en: e.target.value })} className="input" dir="ltr" /></div>
          </div>
          {!buildingModal.id && (
            <div><label className="label">{ar ? 'الكود (اختياري)' : 'Code (optional)'}</label><input value={buildingModal.code} onChange={e => setBuildingModal({ ...buildingModal, code: e.target.value })} className="input" dir="ltr" /></div>
          )}
          <div className="flex justify-end gap-2 pt-1">
            <button onClick={() => setBuildingModal(null)} className="btn-secondary">{ar ? 'إلغاء' : 'Cancel'}</button>
            <button onClick={saveBuilding} disabled={saving} className="btn-primary">{saving ? (ar ? 'جاري الحفظ...' : 'Saving...') : (ar ? 'حفظ' : 'Save')}</button>
          </div>
        </ModalShell>
      )}

      {floorModal && (
        <ModalShell title={floorModal.id ? (ar ? 'تعديل الطابق' : 'Edit Floor') : (ar ? 'إضافة طابق' : 'Add Floor')} onClose={() => setFloorModal(null)}>
          {!floorModal.id && (
            <div>
              <label className="label">{ar ? 'رقم الطابق' : 'Floor Number'}</label>
              <input type="number" value={floorModal.floor_number} onChange={e => setFloorModal({ ...floorModal, floor_number: e.target.value })} className="input" />
            </div>
          )}
          <div className="grid grid-cols-2 gap-3">
            <div><label className="label">{ar ? 'الاسم (عربي)' : 'Name (Arabic)'}</label><input value={floorModal.name_ar} onChange={e => setFloorModal({ ...floorModal, name_ar: e.target.value })} className="input" placeholder={ar ? 'الطابق الأول' : 'First floor'} /></div>
            <div><label className="label">{ar ? 'الاسم (إنجليزي)' : 'Name (English)'}</label><input value={floorModal.name_en} onChange={e => setFloorModal({ ...floorModal, name_en: e.target.value })} className="input" dir="ltr" /></div>
          </div>
          <div className="flex justify-end gap-2 pt-1">
            <button onClick={() => setFloorModal(null)} className="btn-secondary">{ar ? 'إلغاء' : 'Cancel'}</button>
            <button onClick={saveFloor} disabled={saving} className="btn-primary">{saving ? (ar ? 'جاري الحفظ...' : 'Saving...') : (ar ? 'حفظ' : 'Save')}</button>
          </div>
        </ModalShell>
      )}

      {planModal && (
        <ModalShell title={planModal.id ? (ar ? 'تعديل خطة السعر' : 'Edit Rate Plan') : (ar ? 'إضافة خطة سعر موسمية' : 'Add Seasonal Rate Plan')} onClose={() => setPlanModal(null)}>
          <div className="grid grid-cols-2 gap-3">
            <div><label className="label">{ar ? 'الاسم (عربي) *' : 'Name (Arabic) *'}</label><input value={planModal.name_ar} onChange={e => setPlanModal({ ...planModal, name_ar: e.target.value })} className="input" /></div>
            <div><label className="label">{ar ? 'الاسم (إنجليزي) *' : 'Name (English) *'}</label><input value={planModal.name_en} onChange={e => setPlanModal({ ...planModal, name_en: e.target.value })} className="input" dir="ltr" /></div>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="label">{ar ? 'خطة الوجبات' : 'Meal Plan'}</label>
              <select value={planModal.meal_plan} onChange={e => setPlanModal({ ...planModal, meal_plan: e.target.value })} className="input">
                {['RO', 'BB', 'HB', 'FB', 'AI'].map(m => <option key={m} value={m}>{m}</option>)}
              </select>
            </div>
            <div>
              <label className="label">{ar ? 'نوع الغرفة (فارغ = كل الأنواع)' : 'Room Type (empty = all types)'}</label>
              <select value={planModal.room_type_id} onChange={e => setPlanModal({ ...planModal, room_type_id: e.target.value })} className="input">
                <option value="">{ar ? 'كل الأنواع' : 'All types'}</option>
                {meta.roomTypes.map(t => <option key={t.id} value={t.id}>{t.name_ar}</option>)}
              </select>
            </div>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="label">{ar ? 'معامل السعر (مثال: 1.2 = +20%)' : 'Multiplier (e.g. 1.2 = +20%)'}</label>
              <input type="number" step="0.01" min={0} value={planModal.multiplier} onChange={e => setPlanModal({ ...planModal, multiplier: e.target.value })} className="input" />
            </div>
            <div>
              <label className="label">{ar ? 'سعر ثابت (اختياري — يتغلب على المعامل)' : 'Fixed Rate (optional — beats the multiplier)'}</label>
              <input type="number" step="0.01" min={0} value={planModal.fixed_rate} onChange={e => setPlanModal({ ...planModal, fixed_rate: e.target.value })} className="input" placeholder={ar ? 'بدون سعر ثابت' : 'No fixed rate'} />
            </div>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div><label className="label">{ar ? 'من تاريخ' : 'Start Date'}</label><input type="date" value={planModal.start_date} onChange={e => setPlanModal({ ...planModal, start_date: e.target.value })} className="input" /></div>
            <div><label className="label">{ar ? 'إلى تاريخ' : 'End Date'}</label><input type="date" value={planModal.end_date} onChange={e => setPlanModal({ ...planModal, end_date: e.target.value })} className="input" /></div>
          </div>
          <label className="flex items-center gap-2 cursor-pointer">
            <input type="checkbox" checked={planModal.is_active} onChange={e => setPlanModal({ ...planModal, is_active: e.target.checked })} />
            <span className="font-semibold">{ar ? 'الخطة مفعّلة' : 'Plan active'}</span>
          </label>
          <p className="text-[11px] text-slate-500">{ar ? 'الخطة تطبَّق على الحجوزات الجديدة داخل تواريخها فقط، ولا تغيّر أي حجز سابق.' : 'The plan applies only to new bookings inside its dates — it never changes an old booking.'}</p>
          <div className="flex justify-end gap-2 pt-1">
            <button onClick={() => setPlanModal(null)} className="btn-secondary">{ar ? 'إلغاء' : 'Cancel'}</button>
            <button onClick={savePlan} disabled={saving} className="btn-primary">{saving ? (ar ? 'جاري الحفظ...' : 'Saving...') : (ar ? 'حفظ' : 'Save')}</button>
          </div>
        </ModalShell>
      )}

      {statusModal && (
        <ModalShell title={ar ? `تغيير حالة الغرفة #${statusModal.room.room_number}` : `Change Status of Room #${statusModal.room.room_number}`} onClose={() => setStatusModal(null)}>
          <div>
            <label className="label">{ar ? 'الحالة الجديدة' : 'New Status'}</label>
            <select value={statusModal.status} onChange={e => setStatusModal({ ...statusModal, status: e.target.value })} className="input">
              {ROOM_STATUSES.map(s => <option key={s} value={s}>{ar ? (STATUS_AR[s] || s) : s}</option>)}
            </select>
          </div>
          <div>
            <label className="label">{ar ? 'السبب' : 'Reason'}</label>
            <input value={statusModal.reason} onChange={e => setStatusModal({ ...statusModal, reason: e.target.value })} className="input" placeholder={ar ? 'مثال: الغرفة تحتاج صيانة' : 'e.g. Room needs maintenance'} />
          </div>
          <div className="flex justify-end gap-2 pt-1">
            <button onClick={() => setStatusModal(null)} className="btn-secondary">{ar ? 'إلغاء' : 'Cancel'}</button>
            <button onClick={applyStatus} disabled={saving} className="btn-primary">{saving ? (ar ? 'جاري الحفظ...' : 'Saving...') : (ar ? 'حفظ الحالة' : 'Save Status')}</button>
          </div>
        </ModalShell>
      )}

      {photosRoom && (
        <RoomPhotosModal
          roomId={photosRoom.id}
          roomNumber={photosRoom.room_number}
          lang={lang}
          canEdit={canEditPhotos}
          onClose={() => setPhotosRoom(null)}
          onChanged={load}
        />
      )}
    </div>
  );
};
