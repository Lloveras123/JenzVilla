CREATE DATABASE IF NOT EXISTS JenzVilla
  CHARACTER SET utf8mb4
  COLLATE utf8mb4_unicode_ci;

USE JenzVilla;

CREATE TABLE IF NOT EXISTS rooms (
  id VARCHAR(32) PRIMARY KEY,
  name VARCHAR(100) NOT NULL,
  code VARCHAR(32) NOT NULL UNIQUE,
  has_sensors BOOLEAN NOT NULL DEFAULT FALSE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS devices (
  id VARCHAR(64) PRIMARY KEY,
  room_id VARCHAR(32) NOT NULL,
  name VARCHAR(100) NOT NULL,
  device_type VARCHAR(32) NOT NULL,
  pin_number TINYINT UNSIGNED NOT NULL,
  FOREIGN KEY (room_id) REFERENCES rooms(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS users (
  id VARCHAR(64) PRIMARY KEY,
  username VARCHAR(64) NOT NULL UNIQUE,
  name VARCHAR(100) NOT NULL,
  role VARCHAR(20) NOT NULL,
  room_id VARCHAR(32) NULL,
  password_salt VARCHAR(64) NOT NULL,
  password_hash VARCHAR(128) NOT NULL,
  FOREIGN KEY (room_id) REFERENCES rooms(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS alerts (
  id VARCHAR(64) PRIMARY KEY,
  type VARCHAR(50) NOT NULL,
  title VARCHAR(255) NOT NULL,
  room_id VARCHAR(32) NOT NULL,
  detail TEXT NOT NULL,
  display_time VARCHAR(100) NOT NULL,
  acknowledged BOOLEAN NOT NULL DEFAULT FALSE,
  acknowledged_by VARCHAR(100) NULL,
  acknowledged_at VARCHAR(40) NULL,
  created_at VARCHAR(40) NOT NULL,
  INDEX alerts_created_at (created_at),
  FOREIGN KEY (room_id) REFERENCES rooms(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS activity (
  id VARCHAR(64) PRIMARY KEY,
  created_at VARCHAR(40) NOT NULL,
  display_time VARCHAR(100) NOT NULL,
  actor VARCHAR(100) NOT NULL,
  action VARCHAR(255) NOT NULL,
  result VARCHAR(255) NOT NULL,
  kind VARCHAR(32) NOT NULL,
  INDEX activity_created_at (created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS settings (
  setting_key VARCHAR(64) PRIMARY KEY,
  setting_value BOOLEAN NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

INSERT INTO rooms (id, name, code, has_sensors) VALUES
  ('room-1', 'Room 1', 'RM-001', FALSE),
  ('room-5', 'Room 5', 'RM-005', FALSE),
  ('room-karaoke', 'Karaoke Room', 'RM-003', FALSE)
ON DUPLICATE KEY UPDATE
  name = VALUES(name),
  code = VALUES(code),
  has_sensors = VALUES(has_sensors);

-- Migrate the former Room 2 configuration to Room 5 before removing Room 2.
-- Room 5 is created above first so all foreign-key updates remain valid.
UPDATE users SET room_id = 'room-5' WHERE room_id = 'room-2';
UPDATE alerts SET room_id = 'room-5' WHERE room_id = 'room-2';
UPDATE devices SET room_id = 'room-5' WHERE room_id = 'room-2';
DELETE FROM rooms WHERE id = 'room-2';

INSERT INTO devices (id, room_id, name, device_type, pin_number) VALUES
  ('room-1-lock', 'room-1', 'Door lock relay', 'relay', 4),
  ('room-1-light', 'room-1', 'Light relay', 'relay', 5),
  ('room-5-lock', 'room-5', 'Door lock relay', 'relay', 8),
  ('room-5-light', 'room-5', 'Light relay', 'relay', 9),
  ('room-karaoke-lock', 'room-karaoke', 'Door lock relay', 'relay', 10),
  ('room-karaoke-light', 'room-karaoke', 'Light relay', 'relay', 11)
ON DUPLICATE KEY UPDATE
  room_id = VALUES(room_id),
  name = VALUES(name),
  device_type = VALUES(device_type),
  pin_number = VALUES(pin_number);

DELETE FROM devices
WHERE id IN ('room-1-door', 'room-1-motion', 'room-2-lock', 'room-2-light');
