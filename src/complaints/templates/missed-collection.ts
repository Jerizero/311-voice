import type { ComplaintTemplate } from '../types.js';

export const missedCollectionTemplate: ComplaintTemplate = {
  type: 'missed-collection',
  displayName: 'Missed Garbage/Recycling Collection',
  description: 'Report trash, recycling, or compost that was not collected',
  locationField: 'address',
  requiredFields: [
    {
      name: 'address',
      label: 'Address',
      type: 'text',
    },
    {
      name: 'collectionType',
      label: 'Type of collection missed',
      type: 'select',
      options: ['Trash', 'Recycling', 'Compost'],
    },
  ],
  optionalFields: [
    {
      name: 'scheduledDay',
      label: 'Scheduled collection day',
      type: 'text',
    },
  ],
  openDataComplaintTypes: ['Missed Collection', 'Missed Collection (All Materials)'],
};
