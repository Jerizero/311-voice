import type { GenerateFn } from '../../src/conversation/manager.js';

/** Create a mock generate function that returns canned responses in order */
export function mockGenerate(responses: string[]): GenerateFn {
  let index = 0;
  return async (_prompt: string) => {
    if (index >= responses.length) {
      throw new Error(`Mock generate ran out of responses (called ${index + 1} times, only ${responses.length} responses provided)`);
    }
    return responses[index++];
  };
}

/** Standard classification response for snow-ice */
export const CLASSIFY_SNOW_ICE = JSON.stringify({
  complaintType: 'snow-ice',
  confidence: 0.95,
  extractedFields: {
    address: '123 Main Street',
    locationType: 'Sidewalk',
  },
});

/** Classification with missing fields */
export const CLASSIFY_SNOW_ICE_PARTIAL = JSON.stringify({
  complaintType: 'snow-ice',
  confidence: 0.9,
  extractedFields: {
    address: '456 Broadway',
  },
});

/** Extraction response for location type */
export const EXTRACT_LOCATION_TYPE = JSON.stringify({
  locationType: 'Sidewalk',
});

/** Follow-up question */
export const FOLLOW_UP_LOCATION = 'What type of location is this? Options: Sidewalk, Corner crossing/crosswalk, Fire hydrant, Bus stop';

/** Malformed response (not valid JSON) */
export const MALFORMED_RESPONSE = 'Sure, I can help with that! Let me classify...';

export const CLASSIFY_TRACK = JSON.stringify({ intent: 'track', query: 'status of my filed complaint' });
export const CLASSIFY_HISTORY = JSON.stringify({ intent: 'history', query: 'list my complaints' });
export const EXTRACT_CANCEL = JSON.stringify({ intent: 'cancel' });
export const EXTRACT_SWITCH_POTHOLE = JSON.stringify({ intent: 'switch', complaintType: 'pothole', extractedFields: { location: '5th Ave', address: 'should-be-ignored' } });
export const EXTRACT_SWITCH_POTHOLE_COMPLETE = JSON.stringify({ intent: 'switch', complaintType: 'pothole', extractedFields: { location: '5th Ave', surface: 'Street/roadway' } });
export const EXTRACT_SWITCH_MISSING_TYPE = JSON.stringify({ intent: 'switch' });
export const CLASSIFY_POTHOLE_PARTIAL = JSON.stringify({ complaintType: 'pothole', confidence: 0.92, extractedFields: { location: '5th Ave' } });
export const FOLLOW_UP_POTHOLE_SURFACE = 'Where is the pothole located? Options: Street/roadway, Bike lane, Crosswalk';
