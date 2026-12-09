import washingPrograms from './washingPrograms.json' with { type: 'json' };

const ALLOWED_MAX_SPIN_UI = 1000;
const OPTION_NAMES_RU = {
  prewash: 'Предварительная стирка',
  extra_rinse: 'Доп. полоскание',
  anti_crease: 'Антисминание',
};

function getWashOptionDelta(program, opt, durationDeltas = {}) {
  if (!opt) return 0;
  if (opt === 'prewash') return Number(durationDeltas?.prewash ?? 20);
  if (opt === 'extra_rinse') {
    return program?.extraRinseDelta != null
      ? Number(program.extraRinseDelta)
      : Number(durationDeltas?.extra_rinse_fallback_estimated ?? 15);
  }
  if (opt === 'anti_crease') return Number(durationDeltas?.anti_crease ?? 0);
  return 0;
}

export function formatMinutesRu(minutes) {
  const mins = Number(minutes);
  if (!Number.isFinite(mins) || mins < 0) return '';
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  if (h && m) return `${h} ч ${m} мин`;
  if (h) return `${h} ч`;
  return `${m} мин`;
}

export function normalizeAndCalculate(rawConfig) {
  if (!rawConfig || typeof rawConfig !== 'object' || Array.isArray(rawConfig)) {
    return { error: 'Укажите параметры программы.' };
  }

  const programId = typeof rawConfig.programId === 'string' ? rawConfig.programId.trim() : '';
  const program = washingPrograms.programs.find(p => p.id === programId);
  if (!program) {
    return { error: 'Неизвестная программа стирки.' };
  }

  // Validate & normalize temp
  let temp = null;
  const temps = Array.isArray(program.temps) ? program.temps : [];
  if (temps.length === 0) {
    if (rawConfig.temp !== null && rawConfig.temp !== undefined) {
      return { error: 'Для этой программы температура не настраивается.' };
    }
    temp = null;
  } else {
    if (rawConfig.temp === null || rawConfig.temp === undefined || rawConfig.temp === '') {
      temp = program.defaultTemp;
    } else {
      const parsedTemp = Number(rawConfig.temp);
      if (!Number.isFinite(parsedTemp) || !temps.includes(parsedTemp)) {
        return { error: 'Недопустимая температура для выбранной программы.' };
      }
      temp = parsedTemp;
    }
  }

  // Validate & normalize timeSave
  const timeSave = Boolean(rawConfig.timeSave);
  if (timeSave && !program.timeSave) {
    return { error: 'Ускорение недоступно для выбранной программы.' };
  }

  // Validate & normalize steam
  let steam = false;
  if (program.steamMode === 'always') {
    steam = true;
  } else if (program.steamMode === 'optional') {
    steam = Boolean(rawConfig.steam);
  } else {
    if (rawConfig.steam) {
      return { error: 'Пар недоступен для выбранной программы.' };
    }
    steam = false;
  }

  // Validate & normalize spin (null = default, or step in program.spinSteps capped at min(program.maxSpin, 1000))
  let spin = null;
  const allowedMaxSpin = Math.min(Number(program.maxSpin) || ALLOWED_MAX_SPIN_UI, ALLOWED_MAX_SPIN_UI);
  const allowedSpinSteps = (Array.isArray(program.spinSteps) ? program.spinSteps : []).filter(rpm => rpm <= allowedMaxSpin);
  if (rawConfig.spin !== null && rawConfig.spin !== undefined && rawConfig.spin !== '') {
    const parsedSpin = Number(rawConfig.spin);
    if (!Number.isInteger(parsedSpin) || !allowedSpinSteps.includes(parsedSpin)) {
      return { error: 'Недопустимые обороты отжима для выбранной программы.' };
    }
    spin = parsedSpin;
  }

  // Validate & normalize selectedOption (single radio)
  let selectedOption = null;
  if (rawConfig.selectedOption !== null && rawConfig.selectedOption !== undefined && rawConfig.selectedOption !== '') {
    const opt = String(rawConfig.selectedOption);
    if (!['prewash', 'extra_rinse', 'anti_crease'].includes(opt) || !program.options?.[opt]) {
      return { error: 'Недопустимая доп. опция для выбранной программы.' };
    }
    selectedOption = opt;
  }

  // Calculate exact minutes & isExact (exact parity with public/app.js calculateWashDuration)
  const durationDeltas = washingPrograms.durationDeltasMinutes || {};
  const tempKey = temp != null ? String(temp) : null;
  let minutes = (tempKey != null && program.tempMinutes && program.tempMinutes[tempKey] != null)
    ? Number(program.tempMinutes[tempKey])
    : Number(program.defaultMinutes);

  if (timeSave && program.timeSave) {
    if (tempKey != null && program.timeSaveMinutesByTemp && program.timeSaveMinutesByTemp[tempKey] != null) {
      minutes = Number(program.timeSaveMinutesByTemp[tempKey]);
    } else if (program.id === 'cotton' && temp != null && Number(temp) <= 20) {
      minutes = 71;
    } else {
      minutes += Number(program.timeSaveDelta) || 0;
    }
  }

  if (steam && program.steamMode === 'optional') {
    minutes += Number(program.steamDelta) || 0;
  }

  if (spin === 0) {
    minutes += Number(program.spinOffDelta) || 0;
  }

  const defOpt = program.defaultOption ?? null;
  if (selectedOption !== defOpt) {
    minutes += getWashOptionDelta(program, selectedOption, durationDeltas) - getWashOptionDelta(program, defOpt, durationDeltas);
  }

  minutes = Math.max(2, minutes);
  const slots = Math.ceil(minutes / 30);

  const changed = [];
  if (temps.length > 0 && temp != null && Number(temp) !== program.defaultTemp) {
    changed.push('temp');
  }
  if (program.timeSave && timeSave) {
    changed.push('timeSave');
  }
  if (program.steamMode === 'optional' && steam) {
    changed.push('steam');
  }
  const isSpinChanged = spin !== null && spin !== undefined && Number(spin) !== program.maxSpin;
  if (isSpinChanged) {
    changed.push('spin');
  }
  if (selectedOption !== defOpt) {
    changed.push('option');
  }

  const isCotton30TimeSaveExact = (
    program.id === 'cotton' &&
    temp != null &&
    Number(temp) === 30 &&
    Boolean(timeSave) &&
    !steam &&
    !isSpinChanged &&
    selectedOption === defOpt
  );

  let isExact = false;
  if (changed.length === 0 || isCotton30TimeSaveExact) {
    isExact = true;
  } else if (changed.length === 1) {
    const key = changed[0];
    if (key === 'temp') {
      const hasSupportedTemp = temps.includes(Number(temp));
      const hasMappedTempMinutes = tempKey != null && program.tempMinutes != null && program.tempMinutes[tempKey] != null;
      isExact = hasSupportedTemp && hasMappedTempMinutes && Boolean(program.verified?.temps ?? program.verified?.temp);
    } else if (key === 'option') {
      isExact = (selectedOption === null || selectedOption === 'anti_crease')
        ? true
        : Boolean(program.verified?.[selectedOption]);
    } else {
      isExact = Boolean(program.verified?.[key]);
    }
  } else {
    isExact = false;
  }

  const normalizedConfig = {
    programId: program.id,
    temp,
    timeSave,
    steam,
    spin,
    selectedOption,
  };

  const configKey = `${program.id}|t=${temp ?? 'auto'}|ts=${timeSave ? 1 : 0}|st=${steam ? 1 : 0}|sp=${spin ?? 'def'}|opt=${selectedOption ?? 'none'}`;

  const summaryParts = [program.nameRu];
  if (temp !== null) summaryParts.push(temp === 0 ? 'хол. (--)' : `${temp}°C`);
  if (spin === 0) summaryParts.push('без отжима');
  else if (spin !== null) summaryParts.push(`${spin} об/мин`);
  if (timeSave) summaryParts.push('Ускорение');
  if (steam && program.steamMode === 'optional') summaryParts.push('Пар');
  if (selectedOption) summaryParts.push(OPTION_NAMES_RU[selectedOption] || selectedOption);
  else if (defOpt) summaryParts.push(`без «${OPTION_NAMES_RU[defOpt] || defOpt}»`);

  return {
    program,
    normalizedConfig,
    configKey,
    minutes,
    slots,
    isExact,
    summaryRu: summaryParts.join(' · '),
  };
}
