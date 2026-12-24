// SPDX-License-Identifier: Apache-2.0
/**
 * Normalized vehicle constants ported from G-Two/subarulink v0.7.22rc2
 * (`subarulink/const.py`).
 *
 * Original Python library: https://github.com/G-Two/subarulink
 */

export const COUNTRY_USA = "USA";
export const COUNTRY_CAN = "CAN";

// Normalized vehicle status field names
export const AVG_FUEL_CONSUMPTION = "AVG_FUEL_CONSUMPTION";
export const DIST_TO_EMPTY = "DISTANCE_TO_EMPTY_FUEL";
export const DOOR_BOOT_POSITION = "DOOR_BOOT_POSITION";
export const DOOR_ENGINE_HOOD_POSITION = "DOOR_ENGINE_HOOD_POSITION";
export const DOOR_FRONT_LEFT_POSITION = "DOOR_FRONT_LEFT_POSITION";
export const DOOR_FRONT_RIGHT_POSITION = "DOOR_FRONT_RIGHT_POSITION";
export const DOOR_REAR_LEFT_POSITION = "DOOR_REAR_LEFT_POSITION";
export const DOOR_REAR_RIGHT_POSITION = "DOOR_REAR_RIGHT_POSITION";
export const EV_CHARGER_STATE_TYPE = "EV_CHARGER_STATE_TYPE";
export const EV_DISTANCE_TO_EMPTY = "EV_DISTANCE_TO_EMPTY";
export const EV_IS_PLUGGED_IN = "EV_IS_PLUGGED_IN";
export const EV_STATE_OF_CHARGE_PERCENT = "EV_STATE_OF_CHARGE_PERCENT";
export const EV_TIME_TO_FULLY_CHARGED = "EV_TIME_TO_FULLY_CHARGED";
export const EV_TIME_TO_FULLY_CHARGED_UTC = "EV_TIME_TO_FULLY_CHARGED_UTC";
export const LAST_UPDATED_DATE = "LAST_UPDATED_DATE";
export const LATITUDE = "LATITUDE";
export const LOCK_BOOT_STATUS = "LOCK_BOOT_STATUS";
export const LOCK_FRONT_LEFT_STATUS = "LOCK_FRONT_LEFT_STATUS";
export const LOCK_FRONT_RIGHT_STATUS = "LOCK_FRONT_RIGHT_STATUS";
export const LOCK_REAR_LEFT_STATUS = "LOCK_REAR_LEFT_STATUS";
export const LOCK_REAR_RIGHT_STATUS = "LOCK_REAR_RIGHT_STATUS";
export const LONGITUDE = "LONGITUDE";
export const ODOMETER = "ODOMETER";
export const REMAINING_FUEL_PERCENT = "REMAINING_FUEL_PERCENT";
export const TIMESTAMP = "TIMESTAMP";
export const TIRE_PRESSURE_FL = "TYRE_PRESSURE_FRONT_LEFT";
export const TIRE_PRESSURE_FR = "TYRE_PRESSURE_FRONT_RIGHT";
export const TIRE_PRESSURE_RL = "TYRE_PRESSURE_REAR_LEFT";
export const TIRE_PRESSURE_RR = "TYRE_PRESSURE_REAR_RIGHT";
export const VEHICLE_STATE = "VEHICLE_STATE_TYPE";
export const WINDOW_FRONT_LEFT_STATUS = "WINDOW_FRONT_LEFT_STATUS";
export const WINDOW_FRONT_RIGHT_STATUS = "WINDOW_FRONT_RIGHT_STATUS";
export const WINDOW_REAR_LEFT_STATUS = "WINDOW_REAR_LEFT_STATUS";
export const WINDOW_REAR_RIGHT_STATUS = "WINDOW_REAR_RIGHT_STATUS";
export const WINDOW_SUNROOF_STATUS = "WINDOW_SUNROOF_STATUS";

// EV_CHARGER_STATE_TYPE Values
export const CHARGING = "CHARGING";
export const NOT_CHARGING = "CHARGING_STOPPED";

// Door Values
export const DOOR_OPEN = "OPEN";
export const DOOR_CLOSED = "CLOSED";

// Lock Values
export const LOCK_LOCKED = "LOCKED";
export const LOCK_UNLOCKED = "UNLOCKED";
export const LOCK_UNKNOWN = "UNKNOWN";

// Window Values
export const WINDOW_OPEN = "OPEN";
export const WINDOW_VENTED = "VENTED";
export const WINDOW_CLOSED = "CLOSE";
export const WINDOW_UNKNOWN = "UNKNOWN";

// Sunroof Values
export const SUNROOF_OPEN = "OPEN";
export const SUNROOF_SLIDE_PARTLY_OPEN = "SLIDE_PARTLY_OPEN";
export const SUNROOF_TILT = "TILT";
export const SUNROOF_TILT_PARTLY_OPEN = "TILT_PARTLY_OPEN";
export const SUNROOF_CLOSED = "CLOSE";

// VEHICLE_STATE Values
export const IGNITION_OFF = "IGNITION_OFF";
export const IGNITION_ACC = "IGN-ACC";
export const IGNITION_ON = "IGNITION_ON";
export const IGNITION_ON_LEGACY = "IGN-ON"; // Older API responses; normalized to IGNITION_ON
export const IGNITION_ON_REMOTE = "ENGINE_ON_REMOTE_START";

export const NOT_EQUIPPED = "NOT_EQUIPPED";

// Remote start climate preset keys
export const HEAT_SEAT_LEFT = "heatedSeatFrontLeft";
export const HEAT_SEAT_RIGHT = "heatedSeatFrontRight";
export const HEAT_SEAT_OFF = "OFF";
export const PRESET_NAME = "name";

// Unlock doors constants
export const WHICH_DOOR = "unlockDoorType";
export const ALL_DOORS = "ALL_DOORS_CMD";
export const DRIVERS_DOOR = "FRONT_LEFT_DOOR_CMD";
export const TAILGATE_DOOR = "TAILGATE_DOOR_CMD";
export const VALID_DOORS = new Set<string>([ALL_DOORS, DRIVERS_DOOR, TAILGATE_DOOR]);

// Erroneous / sentinel values
export const BAD_AVG_FUEL_CONSUMPTION = "16383";
export const BAD_DISTANCE_TO_EMPTY_FUEL = "16383";
export const BAD_EV_TIME_TO_FULLY_CHARGED = "65535";
export const BAD_TIRE_PRESSURE = "32767";
export const BAD_LONGITUDE = 180;
export const BAD_LATITUDE = 90;
export const BAD_ODOMETER = null;
export const BAD_SENSOR_VALUES: ReadonlyArray<string | number | null> = [
  BAD_AVG_FUEL_CONSUMPTION,
  BAD_DISTANCE_TO_EMPTY_FUEL,
  BAD_EV_TIME_TO_FULLY_CHARGED,
  BAD_TIRE_PRESSURE,
  BAD_ODOMETER,
];
export const UNKNOWN = "UNKNOWN";
export const BAD_BINARY_SENSOR_VALUES: ReadonlyArray<string> = [UNKNOWN, NOT_EQUIPPED];

export const LOCATION_VALID = "LOCATION_VALID";

export const POLL_INTERVAL = 7200;
export const FETCH_INTERVAL = 300;
