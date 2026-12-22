import type { ComplaintTemplate } from '../types.js';

export const potholeTemplate: ComplaintTemplate = {
  type: 'pothole',
  displayName: 'Pothole',
  description: 'Report a pothole or street surface defect',
  locationField: 'location',
  requiredFields: [
    {
      name: 'location',
      label: 'Street location or intersection',
      type: 'text',
    },
    {
      name: 'surface',
      label: 'Where',
      type: 'select',
      options: ['Street/roadway', 'Bike lane', 'Crosswalk'],
    },
  ],
  optionalFields: [
    {
      name: 'details',
      label: 'Additional details',
      type: 'text',
    },
  ],
  openDataComplaintTypes: ['Street Condition', 'Pothole'],
};
