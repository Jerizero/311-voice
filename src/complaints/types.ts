import type { GeocoderResult, NYCLocation } from '../geo/nyc-geocoder.js';

export type ComplaintType =
  | 'illegal-parking'
  | 'heat-hot-water'
  | 'traffic-signal'
  | 'snow-ice'
  | 'missed-collection'
  | 'blocked-sidewalk'
  | 'noise-residential'
  | 'rodent'
  | 'pothole'
  | 'graffiti';

export type ComplaintStatus = 'draft' | 'submitted' | 'confirmed';

export interface Field {
  name: string;
  label: string;
  required: boolean;
  type: 'text' | 'select' | 'boolean';
  options?: string[]; // For select fields
}

export interface ComplaintTemplate {
  type: ComplaintType;
  displayName: string;
  description: string;
  locationField: string;
  requiredFields: Field[];
  optionalFields: Field[];
  portalCategory: string;
  /** Exact NYC Open Data (erm2-nwe9) complaint_type values for status tracking. */
  openDataComplaintTypes?: string[];
}

export interface ComplaintData {
  id?: number;
  type: ComplaintType;
  status: ComplaintStatus;
  fields: Record<string, string | boolean | null>;
  /** Portal SR reference the user pasted back (311-XXXXXXXX). */
  confirmationNumber: string | null;
  createdAt: Date;
  submittedAt: Date | null;
  // Location + NYC Open Data tracking (all optional; populated as available).
  latitude?: number | null;
  longitude?: number | null;
  borough?: string | null;
  /** Matched NYC Open Data unique_key (distinct from the portal SR number). */
  nycUniqueKey?: string | null;
  /** Last-known status from NYC Open Data. */
  nycStatus?: string | null;
  nycCheckedAt?: Date | null;
  /** NYC Open Data unique_key values previously unlinked by the user. */
  nycRejectedKeys?: string[];
}

export interface ConversationMessage {
  role: 'user' | 'assistant';
  content: string;
}

export interface ConversationState {
  currentComplaint: Partial<ComplaintData> | null;
  gatheredFields: Record<string, string | boolean | null>;
  messages: ConversationMessage[];
  awaitingConfirmation: boolean;
  /** After handoff, we're waiting for the user to paste an SR number or skip. */
  awaitingSubmissionNumber: boolean;
  /** The saved complaint id awaiting an SR number. */
  pendingComplaintId: number | null;
  /** Location string that produced pendingGeocode. */
  pendingGeocodeLocation?: string | null;
  /** Cached geocode result for the current location string. */
  pendingGeocode?: GeocoderResult | null;
  /** Currently selected geocoded location for confirmation and handoff. */
  selectedLocation?: NYCLocation | null;
  /** Distinct verified candidate matches available for selection at confirmation. */
  locationCandidates?: NYCLocation[];
}
