export type Lang = 'ar' | 'en';

export interface UserSession {
  id: number;
  propertyId: number;
  username: string;
  fullName: string;
  roleCode: string;
  roleNameAr: string;
  roleNameEn: string;
  department: string;
  preferredLang: string;
  permissions: string[];
}

export interface HotelProperty {
  id: number;
  code: string;
  name_ar: string;
  name_en: string;
  currency: string;
  tax_rate: number;
  service_charge_rate: number;
  city_tax_rate: number;
  timezone: string;
  check_in_time: string;
  check_out_time: string;
  address: string;
  phone: string;
  email: string;
  tax_number: string;
  require_gateway_settlement_for_card: number;
  enable_separation_of_duties: number;
  allow_negative_stock: number;
  // Settings Center (migration 009) — every field optional here because
  // older cached property objects may not carry them yet.
  tax_enabled?: number;
  service_charge_enabled?: number;
  city_tax_enabled?: number;
  pos_tax_enabled?: number;
  deposit_percent?: number;
  deposit_block_checkin?: number;
  cancel_free_days?: number;
  cancel_fee_nights?: number;
  no_show_fee_nights?: number;
  half_day_checkin_time?: string;
  half_day_checkout_time?: string;
  default_language?: string;
  default_adults?: number;
  default_children?: number;
  fx_source_primary?: string;
  fx_source_fallback?: string;
  date_format?: string;
}

export type RouteKey =
  | 'dashboard'
  | 'calendar'
  | 'reservations'
  | 'frontdesk'
  | 'shifts'
  | 'night_audit'
  | 'rooming'
  | 'rooms'
  | 'guests'
  | 'guest_register'
  | 'ocr'
  | 'approvals'
  | 'profit_distribution'
  | 'fb'
  | 'laundry'
  | 'tours'
  | 'accounting'
  | 'cash'
  | 'expenses'
  | 'containers'
  | 'inventory'
  | 'housekeeping'
  | 'hr'
  | 'hr_employees'
  | 'hr_attendance'
  | 'hr_advances'
  | 'hr_payroll'
  | 'users'
  | 'roles'
  | 'reports'
  | 'settings'
  | 'admin'
  | 'channels'
  | 'notifications'
  | 'my_devices'
  | 'myboard'
  | 'training'
  | 'whatsapp'
  | 'reviews'
  | 'guest_requests';
