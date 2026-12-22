import type { ComplaintTemplate } from '../types.js';

export const rodentTemplate: ComplaintTemplate = {
  type: 'rodent',
  displayName: 'Rat or Mouse Sighting',
  description: 'Report rats, mice, or conditions that attract rodents',
  locationField: 'address',
  requiredFields: [
    {
      name: 'address',
      label: 'Address',
      type: 'text',
    },
    {
      name: 'sightingType',
      label: 'What you saw',
      type: 'select',
      options: ['Rats', 'Mice', 'Rat droppings/signs', 'Conditions attracting rodents'],
    },
  ],
  optionalFields: [
    {
      name: 'details',
      label: 'Additional details',
      type: 'text',
    },
  ],
  openDataComplaintTypes: ['Rodent'],
};
