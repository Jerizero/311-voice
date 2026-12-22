import type { ComplaintTemplate } from '../types.js';

export const noiseResidentialTemplate: ComplaintTemplate = {
  type: 'noise-residential',
  displayName: 'Residential Noise',
  description: 'Report noise from a residence (loud music, party, banging, talking)',
  locationField: 'address',
  requiredFields: [
    {
      name: 'address',
      label: 'Address',
      type: 'text',
    },
    {
      name: 'noiseType',
      label: 'Type of noise',
      type: 'select',
      options: ['Loud music/party', 'Banging/pounding', 'Loud talking', 'Construction'],
    },
  ],
  optionalFields: [
    {
      name: 'details',
      label: 'Additional details',
      type: 'text',
    },
  ],
  openDataComplaintTypes: ['Noise - Residential'],
};
