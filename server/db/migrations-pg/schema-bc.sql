DELETE FROM device_punch_inbox
WHERE status = 'UNMAPPED'
  AND (person_id LIKE 'TEST-%'
       OR (person_id = '1' AND event_at < '2027-01-01'));
