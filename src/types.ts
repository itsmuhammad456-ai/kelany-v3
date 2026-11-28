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
}

export type RouteKey =
  | 'dashboard'
  | 'calendar'
  | 'reservations'
  | 'frontdesk'
  | 'rooms'
  | 'guests'
  | 'ocr'
  | 'approvals'
  | 'fb'
  | 'laundry'
  | 'tours'
  | 'accounting'
  | 'cash'
  | 'inventory'
  | 'housekeeping'
  | 'hr'
  | 'reports'
  | 'admin';
