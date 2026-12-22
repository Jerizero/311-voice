import type { ComplaintTemplate } from '../types.js';

export const snowIceTemplate: ComplaintTemplate = {
  type: 'snow-ice',
  displayName: 'Snow or Ice on Sidewalk',
  description: 'Report uncleared snow or ice on a sidewalk',
  locationField: 'address',
  requiredFields: [
    {
      name: 'address',
      label: 'Address or intersection',
      type: 'text',
    },
    {
      name: 'locationType',
      label: 'Location type',
      type: 'select',
      options: [
        'Sidewalk',
        'Corner crossing/crosswalk',
        'Fire hydrant',
        'Bus stop',
      ],
    },
  ],
  optionalFields: [
    {
      name: 'extendedArea',
      label: 'Extended area description (if covering multiple blocks)',
      type: 'text',
    },
  ],
  openDataComplaintTypes: ['Snow or Ice', 'Snow'],
};
