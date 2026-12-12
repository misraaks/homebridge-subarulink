// SPDX-License-Identifier: Apache-2.0
/**
 * MySubaru Connected Services HTTP API constants ported from
 * G-Two/subarulink v0.7.21 (`subarulink/_subaru_api/const.py`).
 *
 * Original Python library: https://github.com/G-Two/subarulink
 */

export const API_VERSION = '/g2v33';

export const API_SERVER: Record<string, string> = {
  USA: 'mobileapi.prod.subarucs.com',
  CAN: 'mobileapi.ca.prod.subarucs.com',
};

export const API_MOBILE_APP: Record<string, string> = {
  USA: 'com.subaru.telematics.app.remote',
  CAN: 'ca.subaru.telematics.remote',
};

// Same API for g1 and g2
export const API_LOGIN = '/login.json';
export const API_2FA_CONTACT = '/twoStepAuthContacts.json';
export const API_2FA_SEND_VERIFICATION = '/twoStepAuthSendVerification.json';
export const API_2FA_AUTH_VERIFY = '/twoStepAuthVerify.json';
export const API_SELECT_VEHICLE = '/selectVehicle.json';
export const API_VALIDATE_SESSION = '/validateSession.json';
export const API_VEHICLE_STATUS = '/vehicleStatus.json';

// Similar API for g1 and g2 -- controller replaces 'api_gen' with 'g1' or 'g2'
export const API_LOCK = '/service/api_gen/lock/execute.json';
export const API_UNLOCK = '/service/api_gen/unlock/execute.json';
export const API_HORN_LIGHTS = '/service/api_gen/hornLights/execute.json';
export const API_HORN_LIGHTS_STOP = '/service/api_gen/hornLights/stop.json';
export const API_LIGHTS = '/service/api_gen/lightsOnly/execute.json';
export const API_LIGHTS_STOP = '/service/api_gen/lightsOnly/stop.json';
export const API_CONDITION = '/service/api_gen/condition/execute.json';
export const API_REMOTE_SVC_STATUS = '/service/api_gen/remoteService/status.json';

// Different API for g1 and g2 (hard vehicle wake/update)
export const API_G1_LOCATE_UPDATE = '/service/g1/vehicleLocate/execute.json';
export const API_G1_LOCATE_STATUS = '/service/g1/vehicleLocate/status.json';
export const API_G2_LOCATE_UPDATE = '/service/g2/vehicleStatus/execute.json';
export const API_G2_LOCATE_STATUS = '/service/g2/vehicleStatus/locationStatus.json';

// g1-only API
export const API_G1_HORN_LIGHTS_STATUS = '/service/g1/hornLights/status.json';

// g2-only API
export const API_G2_REMOTE_ENGINE_START = '/service/g2/engineStart/execute.json';
export const API_G2_REMOTE_ENGINE_STOP = '/service/g2/engineStop/execute.json';
export const API_G2_FETCH_RES_USER_PRESETS = '/service/g2/remoteEngineStartSettings/fetch.json';
export const API_G2_FETCH_RES_SUBARU_PRESETS = '/service/g2/climatePresetSettings/fetch.json';
export const API_G2_SAVE_RES_QUICK_START_SETTINGS =
  '/service/g2/remoteEngineQuickStartSettings/save.json';

// EV-only API
export const API_EV_CHARGE_NOW = '/service/g2/phevChargeNow/execute.json';

// vehicleStatus.json fields
export const API_AVG_FUEL_CONSUMPTION = 'avgFuelConsumptionMpg';
export const API_DIST_TO_EMPTY = 'distanceToEmptyFuelMiles10s';
export const API_TIMESTAMP = 'eventDateStr';
export const API_LATITUDE = 'latitude';
export const API_LONGITUDE = 'longitude';
export const API_ODOMETER = 'odometerValue';
export const API_VEHICLE_STATE = 'vehicleStateType';
export const API_TIRE_PRESSURE_FL = 'tirePressureFrontLeftPsi';
export const API_TIRE_PRESSURE_FR = 'tirePressureFrontRightPsi';
export const API_TIRE_PRESSURE_RL = 'tirePressureRearLeftPsi';
export const API_TIRE_PRESSURE_RR = 'tirePressureRearRightPsi';

// condition/execute.json fields
export const API_DOOR_BOOT_POSITION = 'doorBootPosition';
export const API_DOOR_ENGINE_HOOD_POSITION = 'doorEngineHoodPosition';
export const API_DOOR_FRONT_LEFT_POSITION = 'doorFrontLeftPosition';
export const API_DOOR_FRONT_RIGHT_POSITION = 'doorFrontRightPosition';
export const API_DOOR_REAR_LEFT_POSITION = 'doorRearLeftPosition';
export const API_DOOR_REAR_RIGHT_POSITION = 'doorRearRightPosition';
export const API_EV_CHARGER_STATE_TYPE = 'evChargerStateType';
export const API_EV_DISTANCE_TO_EMPTY = 'evDistanceToEmpty';
export const API_EV_IS_PLUGGED_IN = 'evIsPluggedIn';
export const API_EV_STATE_OF_CHARGE_PERCENT = 'evStateOfChargePercent';
export const API_EV_TIME_TO_FULLY_CHARGED = 'evTimeToFullyCharged';
export const API_REMAINING_FUEL_PERCENT = 'remainingFuelPercent';
export const API_LAST_UPDATED_DATE = 'lastUpdatedTime';
export const API_LOCK_BOOT_STATUS = 'doorBootLockStatus';
export const API_LOCK_FRONT_LEFT_STATUS = 'doorFrontLeftLockStatus';
export const API_LOCK_FRONT_RIGHT_STATUS = 'doorFrontRightLockStatus';
export const API_LOCK_REAR_LEFT_STATUS = 'doorRearLeftLockStatus';
export const API_LOCK_REAR_RIGHT_STATUS = 'doorRearRightLockStatus';
export const API_WINDOW_FRONT_LEFT_STATUS = 'windowFrontLeftStatus';
export const API_WINDOW_FRONT_RIGHT_STATUS = 'windowFrontRightStatus';
export const API_WINDOW_REAR_LEFT_STATUS = 'windowRearLeftStatus';
export const API_WINDOW_REAR_RIGHT_STATUS = 'windowRearRightStatus';
export const API_WINDOW_SUNROOF_STATUS = 'windowSunroofStatus';

// selectVehicle.json keys
export const API_VEHICLE_MODEL_NAME = 'modelName';
export const API_VEHICLE_MODEL_YEAR = 'modelYear';
export const API_VEHICLE_NAME = 'nickname';
export const API_VEHICLE_FEATURES = 'features';
export const API_VEHICLE_SUBSCRIPTION_FEATURES = 'subscriptionFeatures';
export const API_VEHICLE_SUBSCRIPTION_STATUS = 'subscriptionStatus';

// Vehicle feature flags
export const API_FEATURE_ACTIVE = 'ACTIVE';
export const API_FEATURE_PHEV = 'PHEV';
export const API_FEATURE_REMOTE_START = 'RES';
export const API_FEATURE_REMOTE_LIST = ['REMOTE', 'COMPANION_PLUS'] as const;
export const API_FEATURE_INFO_LIST = ['SAFETY', 'COMPANION'] as const;
export const API_FEATURE_MOONROOF_LIST = [
  'PANPM-DG2G',
  'PANPM-TUIRWAOC',
  'PANMRF_ES',
  'PANPM-FGTU',
  'PANPM-INTRETR',
  'PANPM-PWRSHD',
  'PANPW-RGF',
  'MOONSTAT',
] as const;
export const API_FEATURE_WINDOWS_LIST = ['PWAAADWWAP', 'WDWSTAT'] as const;
export const API_FEATURE_G1_TELEMATICS = 'g1';
export const API_FEATURE_G2_TELEMATICS = 'g2';
export const API_FEATURE_G3_TELEMATICS = 'g3';
export const API_FEATURE_G4_TELEMATICS = 'g4';
export const API_FEATURE_TPMS = 'TPMS_MIL';
export const API_FEATURE_LOCK_STATUS = 'DOOR_LU_STAT';
export const API_FEATURE_REMOTE_HEATED_SEAT_FRONT = 'RHSF';
export const API_FEATURE_REMOTE_VENTILATED_SEAT_FRONT = 'RVFS';

// G2 Error Codes
export const API_ERROR_SOA_403 = '403-soa-unableToParseResponseBody';
export const API_ERROR_INVALID_CREDENTIALS = 'InvalidCredentials';
export const API_ERROR_SERVICE_ALREADY_STARTED = 'ServiceAlreadyStarted';
export const API_ERROR_INVALID_ACCOUNT = 'invalidAccount';
export const API_ERROR_PASSWORD_WARNING = 'passwordWarning';
export const API_ERROR_ACCOUNT_LOCKED = 'accountLocked';
export const API_ERROR_TOO_MANY_ATTEMPTS = 'tooManyAttempts';
export const API_ERROR_INVALID_TOKEN = 'InvalidToken';
export const API_ERROR_VEHICLE_SETUP = 'VEHICLESETUPERROR';
export const API_ERROR_DEVICE_NOT_AUTHENTICATED = 'DEVICE_NOT_AUTHENTICATED';

// G1 Error Codes
export const API_ERROR_G1_INVALID_PIN = 'SXM40006';
export const API_ERROR_G1_SERVICE_ALREADY_STARTED = 'SXM40009';
export const API_ERROR_G1_PIN_LOCKED = 'SXM40017';

export const API_MAX_SESSION_AGE_MINS = 240;
export const API_SERVICE_REQ_ID = 'serviceRequestId';
export const API_SERVICE_STATE_STARTED = 'started';
export const API_SERVICE_STATE_SCHEDULED = 'scheduled';
export const API_SERVICE_STATE_FINISHED = 'finished';
