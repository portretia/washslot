// Single source of truth for wash program catalogs by machine id.
// Floor 3 uses verified static manual data; Floor 5 uses the Gorenje G200 SimpliCare calculator dataset.

import washingPrograms from './washingPrograms.json' with { type: 'json' };

export const MACHINE_GUIDES = {
  1: {
    floorLabel: '3 этаж',
    maxLoadKg: 6,
    maxSpinRpm: 800,
    subtitle: 'До 6 кг · отжим до 800 об/мин',
    spinRecommendation: 'Рекомендуемый отжим — 600 об/мин, в крайних случаях — до 800 об/мин (берегите машинку).',
    footnotes: [
      'Расход воды, энергии и время могут отличаться в зависимости от загрузки, давления, температуры и жёсткости воды, а также скорости отжима.',
      'Хлопок Эко 60° — эталонная программа при полной загрузке (EN 60456).',
    ],
    programs: [
      { id: 'cotton-90', name: 'Хлопок 90°', temp: 'до 90°C', maxLoadKg: '6 кг', maxSpinRpm: 800, durationMin: 197, waterL: 83, energyKwh: 1.95 },
      { id: 'cotton-40', name: 'Хлопок 40°', temp: 'до 40°C', maxLoadKg: '6 кг', maxSpinRpm: 800, durationMin: 197, waterL: 81, energyKwh: 1.0 },
      { id: 'cotton-20', name: 'Хлопок 20°', temp: 'до 20°C', maxLoadKg: '6 кг', maxSpinRpm: 800, durationMin: 197, waterL: 81, energyKwh: 0.5 },
      { id: 'cotton-60-soak', name: 'Хлопок 60° с замачиванием', temp: 'до 60°C', maxLoadKg: '6 кг', maxSpinRpm: 800, durationMin: 215, waterL: 92, energyKwh: 1.8 },
      { id: 'cotton-eco-60', name: 'Хлопок Эко 60°', temp: 'до 60°C', maxLoadKg: '6 кг', maxSpinRpm: 800, durationMin: 250, waterL: 45, energyKwh: 1.13, tags: ['Эталонная EN 60456'] },
      { id: 'cotton-eco-40', name: 'Хлопок Эко 40°', temp: 'до 40°C', maxLoadKg: '3 кг', maxSpinRpm: 800, durationMin: 195, waterL: 33.7, energyKwh: 0.62 },
      { id: 'synthetics-40', name: 'Синтетика 40°', temp: 'до 40°C', maxLoadKg: '2.5 кг', maxSpinRpm: 800, durationMin: 130, waterL: 66, energyKwh: 0.75 },
      { id: 'synthetics-20', name: 'Синтетика 20°', temp: 'до 20°C', maxLoadKg: '2.5 кг', maxSpinRpm: 800, durationMin: 130, waterL: 66, energyKwh: 0.25 },
      { id: 'mini-30', name: 'Мини 30°', temp: 'до 30°C', maxLoadKg: '6 кг', maxSpinRpm: 800, durationMin: 28, waterL: 60, energyKwh: 0.15 },
      { id: 'hand-wash', name: 'Ручная стирка', temp: 'до 40°C', maxLoadKg: '1.5 кг', maxSpinRpm: 800, durationMin: 65, waterL: 45, energyKwh: 0.45 },
      { id: 'down', name: 'Пух', temp: 'до 40°C', maxLoadKg: '1.5 кг', maxSpinRpm: 800, durationMin: 105, waterL: 85, energyKwh: 0.8 },
      { id: 'shirts', name: 'Рубашки', temp: 'до 40°C', maxLoadKg: '2.5 кг', maxSpinRpm: 800, durationMin: 80, waterL: 42, energyKwh: 0.6 },
      { id: 'drum-clean', name: 'Очистка барабана', temp: 'до 90°C', maxLoadKg: '—', maxSpinRpm: 600, durationMin: 160, waterL: 67, energyKwh: 2.1 },
    ],
  },
  2: {
    mode: 'calculator',
    floorLabel: '5 этаж',
    maxLoadKg: 9,
    maxSpinRpm: 1000,
    subtitle: 'Gorenje G200 SimpliCare · до 9 кг',
    spinRecommendation: 'Рекомендуемый отжим — 800 об/мин, в крайних случаях — до 1000 об/мин (берегите машинку).',
    calculator: washingPrograms,
  },
};

export function getMachineGuide(machineId) {
  return MACHINE_GUIDES[Number(machineId)] || null;
}
