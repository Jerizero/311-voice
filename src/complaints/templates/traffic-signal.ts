import type { ComplaintTemplate } from '../types.js';

export const trafficSignalTemplate: ComplaintTemplate = {
  type: 'traffic-signal',
  displayName: 'Traffic Signal Issue',
  description: 'Report a problem with a traffic light or pedestrian signal',
  locationField: 'intersection',
  requiredFields: [
    {
      name: 'intersection',
      label: 'Intersection (cross streets)',
      type: 'text',
    },
    {
      name: 'problemType',
      label: 'Type of problem',
      type: 'select',
      options: [
        'Signal timing too short',
        'Signal timing too long',
        'Light is out/not working',
        'All lights out',
        'Signal knocked down',
        'Pedestrian signal not working',
        'Request new signal',
        'Other',
      ],
    },
  ],
  optionalFields: [
    {
      name: 'direction',
      label: 'Direction of travel affected',
      type: 'text',
    },
    {
      name: 'timeObserved',
      label: 'Time of day when issue was observed',
      type: 'text',
    },
  ],
  openDataComplaintTypes: ['Traffic Signal Condition'],
};
