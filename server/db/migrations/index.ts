import { migration001 } from './001_core_security.ts';
import { migration002 } from './002_rooms_reservations.ts';
import { migration003 } from './003_accounting_approvals_cash.ts';
import { migration004 } from './004_inventory_procurement_fb_laundry_tours.ts';
import { migration005 } from './005_maintenance_housekeeping_hr.ts';
import { migration006 } from './006_fx_halfday_audit.ts';
import { migration007 } from './007_booking_currency_rooms.ts';
import { migration008 } from './008_suites.ts';
import { migration009 } from './009_settings_center.ts';
import { migration010 } from './010_pos_cards_laundry_pipeline.ts';
import { migration011 } from './011_cashbox_hierarchy.ts';
import { migration012 } from './012_buffet_expanded.ts';
import { migration013 } from './013_credit_customers.ts';
import { migration014 } from './014_city_tax_no_show.ts';
import { migration015 } from './015_cash_containers.ts';
import { migration016 } from './016_payment_containers.ts';
import { migration017 } from './017_order_payments.ts';
import { migration018 } from './018_wallet_payment_method.ts';
import { migration019 } from './019_payment_change.ts';
import { migration020 } from './020_remove_payment_change.ts';
import { migration021 } from './021_shared_cash_container.ts';
import { migration022 } from './022_resync_booking_statuses.ts';
import { migration023 } from './023_per_box_container_balances.ts';
import { migration024 } from './024_four_boxes_container_catalog.ts';
import { migration025 } from './025_currency_exchanges.ts';
import { migration026 } from './026_expenses.ts';
import { migration027 } from './027_notifications_v2.ts';
import { migration028 } from './028_channels.ts';
import { migration029 } from './029_housekeeping_system.ts';
import { migration030 } from './030_group_operations.ts';
import { migration031 } from './031_buffet_track2.ts';
import { migration032 } from './032_gl_track3.ts';
import { migration033 } from './033_fd_shifts.ts';
import { migration034 } from './034_collections.ts';
import { migration035 } from './035_receptionist_cash_view.ts';
import { migration036 } from './036_ocr_spouse_fields.ts';
import { migration037 } from './037_hr_roles_users_payroll.ts';
import { migration038 } from './038_push_notifications.ts';
import { migration039 } from './039_employee_board_geofence.ts';
import { migration040 } from './040_approval_reversal.ts';
import { migration041 } from './041_guest_credit.ts';
import { migration042 } from './042_rate_override_base_rate.ts';
import { migration043 } from './043_profit_distribution.ts';
import { migration044 } from './044_hr_month_close.ts';
import { migration045 } from './045_custody_handovers.ts';
import { migration046 } from './046_fb_repeat_last_order.ts';
import { migration047 } from './047_tours_financial_control.ts';
import { migration048 } from './048_pending_aging.ts';
import { migration049 } from './049_guest_flags_reason.ts';
import { migration050 } from './050_assistant_corrections.ts';
import { migration051 } from './051_cron_runs.ts';
import { migration052 } from './052_live_version.ts';
import { migration053 } from './053_tentative_extra_bed.ts';
import { migration054 } from './054_tentative_deadline.ts';
import { migration055 } from './055_guest_marital_status.ts';
import { migration056 } from './056_device_attendance.ts';
import { migration057 } from './057_leave_policies_shifts.ts';
import { migration058 } from './058_extra_shifts.ts';
import { migration059 } from './059_attendance_control_permissions.ts';
import { migration060 } from './060_advance_earned_cap_late_waiver.ts';
import { migration061 } from './061_remove_qr_attendance.ts';
import { migration062 } from './062_speed_indexes.ts';
import { migration063 } from './063_training_mode.ts';
import { migration064 } from './064_einvoice_eta_format.ts';
import { migration065 } from './065_owner_reports.ts';
import { migration066 } from './066_inventory_purchase_requests.ts';
import { migration067 } from './067_shift_handover_snapshots.ts';
import { migration068 } from './068_backup_restore.ts';
import { migration069 } from './069_role_team_scoping.ts';
import { migration070 } from './070_doc_sequences.ts';
import { migration071 } from './071_night_audit.ts';
import { migration072 } from './072_whatsapp_queue.ts';
import { migration073 } from './073_seasonal_rates.ts';
import { migration074 } from './074_maintenance_faults.ts';
import { migration075 } from './075_room_photos_permission.ts';
import { migration076 } from './076_guest_reviews.ts';
import { migration077 } from './077_perf_journal_lines_index.ts';
import { migration078 } from './078_direct_booking_collection_mode.ts';
import { migration080 } from './080_remove_scan_permission.ts';
import { migration082 } from './082_settings_midflight_snapshots.ts';
import { migration085 } from './085_restore_gate.ts';
import { migration086 } from './086_perf_report_indexes.ts';
import { migration087 } from './087_device_pairing_codes.ts';
import { migration088 } from './088_guest_portal.ts';
import { migration089 } from './089_guest_portal_service_catalog.ts';
import { migration090 } from './090_guest_portal_calls.ts';
import { migration091 } from './091_shift_gate.ts';
import { migration092 } from './092_buffet_laundry_fx.ts';
import { migration093 } from './093_roles_round_fixes.ts';
import { migration094 } from './094_tours_catalog_fx.ts';
import { migration095 } from './095_monthly_essentials.ts';
import { migration096 } from './096_assistant_learning_v2.ts';
import { migration097 } from './097_tours_kelany1_migration.ts';
import { migration098 } from './098_payment_methods_containers.ts';
import { migration099 } from './099_laundry_own_container_link.ts';
import { migration100 } from './100_payment_hierarchy.ts';
import { migration101 } from './101_usd_bank_front_desk_only.ts';
import { migration102 } from './102_device_health_status.ts';
import { migration103 } from './103_guest_search_columns.ts';
import { migration104 } from './104_owner_decisions_0102.ts';
import { migration105 } from './105_device_push_secret.ts';
import { migration106 } from './106_clean_test_punches.ts';

export const ALL_MIGRATIONS = [
  migration001,
  migration002,
  migration003,
  migration004,
  migration005,
  migration006,
  migration007,
  migration008,
  migration009,
  migration010,
  migration011,
  migration012,
  migration013,
  migration014,
  migration015,
  migration016,
  migration017,
  migration018,
  migration019,
  migration020,
  migration021,
  migration022,
  migration023,
  migration024,
  migration025,
  migration026,
  migration027,
  migration028,
  migration029,
  migration030,
  migration031,
  migration032,
  migration033,
  migration034,
  migration035,
  migration036,
  migration037,
  migration038,
  migration039,
  migration040,
  migration041,
  migration042,
  migration043,
  migration044,
  migration045,
  migration046,
  migration047,
  migration048,
  migration049,
  migration050,
  migration051,
  migration052,
  migration053,
  migration054,
  migration055,
  migration056,
  migration057,
  migration058,
  migration059,
  migration060,
  migration061,
  migration062,
  migration063,
  migration064,
  migration065,
  migration066,
  migration067,
  migration068,
  migration069,
  migration070,
  migration071,
  migration072,
  migration073,
  migration074,
  migration075,
  migration076,
  migration077,
  migration078,
  migration080,
  migration082,
  migration085,
  migration086,
  migration087,
  migration088,
  migration089,
  migration090,
  migration091,
  migration092,
  migration093,
  migration094,
  migration095,
  migration096,
  migration097,
  migration098,
  migration099,
  migration100,
  migration101,
  migration102,
  migration103,
  migration104,
  migration105,
  migration106
];
