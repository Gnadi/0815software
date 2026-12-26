import type { Aggregation, ChartKind, ParamType, RunStatus, RunTrigger, ScheduleInterval } from '../shared/types';
import { t } from './i18n';

/**
 * The words for what a report, a chart and a schedule are made of. Only the
 * words: the keys are what is stored and sent, in every language, and a
 * column's name is the author's SQL and shown as it is.
 */
export const AGGREGATION_LABELS: Record<Aggregation, string> = {
  sum: t('sum{#aggregation}'),
  count: t('count{#aggregation}'),
  avg: t('avg{#aggregation}'),
  min: t('min{#aggregation}'),
  max: t('max{#aggregation}'),
};

export const CHART_LABELS: Record<ChartKind, string> = {
  bar: t('bar{#chart}'),
  line: t('line{#chart}'),
  area: t('area{#chart}'),
  pie: t('pie (donut)'),
};

export const PARAM_TYPE_LABELS: Record<ParamType, string> = {
  text: t('text{#type}'),
  number: t('number{#type}'),
  date: t('date{#type}'),
  choice: t('choice{#type}'),
};

export const INTERVAL_LABELS: Record<ScheduleInterval, string> = {
  hourly: t('hourly'),
  daily: t('daily'),
};

export const TRIGGER_LABELS: Record<RunTrigger, string> = {
  manual: t('manual{#run}'),
  scheduled: t('scheduled{#run}'),
};

export const RUN_STATUS_LABELS: Record<RunStatus, string> = {
  ok: t('OK'),
  error: t('ERROR'),
};
