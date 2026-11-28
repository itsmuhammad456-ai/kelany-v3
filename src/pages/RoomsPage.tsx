import React, { useEffect, useState } from 'react';
import { BedDouble, Plus } from 'lucide-react';
import type { HotelProperty, Lang } from '../types';
import { apiFetch } from '../lib/api';
import { fmtMoney } from '../i18n';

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

export const RoomsPage: React.FC<{ lang: Lang; property: HotelProperty | null; refreshSignal: number }> = ({
  lang,
  property,
  refreshSignal
}) => {
  const cur = property?.currency || 'EGP';
  const [rooms, setRooms] = useState<Array<{ id: number; room_number: string; status: string; room_type_name_ar: string; room_type_name_en: string; building_name_ar: string; floor_name_ar: string; base_rate: number; current_guest_info?: string }>>([]);
  const [meta, setMeta] = useState<{ buildings: Array<{ id: number; name_ar: string }>; floors: Array<{ id: number; building_id: number; name_ar: string }>; roomTypes: Array<{ id: number; name_ar: string; base_rate: number }> }>({ buildings: [], floors: [], roomTypes: [] });
  const [filterStatus, setFilterStatus] = useState('');
  const [roomNumber, setRoomNumber] = useState('');
  const [buildingId, setBuildingId] = useState<number>(1);
  const [floorId, setFloorId] = useState<number>(1);
  const [roomTypeId, setRoomTypeId] = useState<number>(1);

  const load = async () => {
    const [rRes, mRes] = await Promise.all([
      apiFetch<{ rooms: typeof rooms }>('/api/rooms'),
      apiFetch<typeof meta>('/api/rooms/meta')
    ]);
    setRooms(rRes.rooms);
    setMeta(mRes);
    if (mRes.buildings[0]) setBuildingId(mRes.buildings[0].id);
    if (mRes.floors[0]) setFloorId(mRes.floors[0].id);
    if (mRes.roomTypes[0]) setRoomTypeId(mRes.roomTypes[0].id);
  };

  useEffect(() => {
    load();
  }, [refreshSignal]);

  const changeStatus = async (id: number, status: string) => {
    await apiFetch(`/api/rooms/${id}/status`, { method: 'PATCH', body: JSON.stringify({ status }) });
    load();
  };

  const addRoom = async (e: React.FormEvent) => {
    e.preventDefault();
    await apiFetch('/api/rooms', {
      method: 'POST',
      body: JSON.stringify({ buildingId, floorId, roomTypeId, roomNumber })
    });
    setRoomNumber('');
    load();
  };

  const visible = rooms.filter((r) => !filterStatus || r.status === filterStatus);

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <BedDouble className="w-5 h-5 text-amber-500" />
          <h2 className="text-lg font-extrabold">{lang === 'ar' ? 'إدارة الغرف والمباني والأسعار' : 'Rooms, Buildings & Rates'}</h2>
        </div>
        <div className="flex flex-wrap gap-1.5 text-xs">
          <button onClick={() => setFilterStatus('')} className={`px-2.5 py-1 rounded-lg border ${!filterStatus ? 'bg-slate-900 text-white' : ''}`}>
            {lang === 'ar' ? 'الكل' : 'All'} ({rooms.length})
          </button>
          {ROOM_STATUSES.map((st) => (
            <button
              key={st}
              onClick={() => setFilterStatus(st)}
              className={`px-2 py-1 rounded-lg border text-[11px] ${filterStatus === st ? 'bg-slate-900 text-white' : ''}`}
            >
              {st}
            </button>
          ))}
        </div>
      </div>

      <form onSubmit={addRoom} className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 p-3 flex flex-wrap gap-2 items-center text-xs">
        <input type="text" value={roomNumber} onChange={(e) => setRoomNumber(e.target.value)} placeholder={lang === 'ar' ? 'رقم الغرفة الجديدة' : 'New Room #'} className="px-2.5 py-1.5 rounded-lg border bg-white dark:bg-slate-800" required />
        <select value={buildingId} onChange={(e) => setBuildingId(Number(e.target.value))} className="px-2.5 py-1.5 rounded-lg border bg-white dark:bg-slate-800">
          {meta.buildings.map((b) => <option key={b.id} value={b.id}>{b.name_ar}</option>)}
        </select>
        <select value={floorId} onChange={(e) => setFloorId(Number(e.target.value))} className="px-2.5 py-1.5 rounded-lg border bg-white dark:bg-slate-800">
          {meta.floors.map((f) => <option key={f.id} value={f.id}>{f.name_ar}</option>)}
        </select>
        <select value={roomTypeId} onChange={(e) => setRoomTypeId(Number(e.target.value))} className="px-2.5 py-1.5 rounded-lg border bg-white dark:bg-slate-800">
          {meta.roomTypes.map((rt) => <option key={rt.id} value={rt.id}>{rt.name_ar} ({fmtMoney(rt.base_rate, cur)})</option>)}
        </select>
        <button className="px-3 py-1.5 rounded-lg bg-amber-500 text-slate-950 font-bold flex items-center gap-1">
          <Plus className="w-3.5 h-3.5" /> {lang === 'ar' ? 'إضافة غرفة' : 'Add Room'}
        </button>
      </form>

      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-3">
        {visible.map((r) => (
          <div key={r.id} className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 p-3.5 space-y-2 text-xs">
            <div className="flex items-center justify-between">
              <div className="font-extrabold text-base">#{r.room_number}</div>
              <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold border ${STATUS_BADGE[r.status] || ''}`}>
                {r.status}
              </span>
            </div>
            <div className="text-slate-600 dark:text-slate-300 font-semibold">{lang === 'ar' ? r.room_type_name_ar : r.room_type_name_en}</div>
            <div className="text-[11px] text-slate-500">{r.building_name_ar} • {r.floor_name_ar} • {fmtMoney(r.base_rate, cur)}</div>
            {r.current_guest_info && <div className="text-[11px] text-blue-600 font-semibold truncate">{r.current_guest_info}</div>}
            <select
              value={r.status}
              onChange={(e) => changeStatus(r.id, e.target.value)}
              className="w-full px-2 py-1 rounded border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-[11px]"
            >
              {ROOM_STATUSES.map((st) => <option key={st} value={st}>{st}</option>)}
            </select>
          </div>
        ))}
      </div>
    </div>
  );
};
