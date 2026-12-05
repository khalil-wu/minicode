/**
 * Portable authoring API for MiniCode inline visualizations and standard chart components.
 * Aligned with Codex Visualize `public-api.d.ts` and MiniCode's native visualization theme tokens
 * (`frontend/src.v2/chat/visualizations/native/visualization-{color,semantic}-roles.d.ts` & `--viz-series-1..6`).
 */
export type Scalar = string | number | boolean | null;
export type JsonValue = Scalar | JsonValue[] | { [key: string]: JsonValue };
export type Domain = [number, number];
export type SortOrder = "original" | "ascending" | "descending";

export type ValueFormat = {
  minimumFractionDigits?: number;
  maximumFractionDigits?: number;
} & (
  | { style: "decimal" | "percent"; currency?: never }
  | { style: "currency"; currency: string }
);

/** Opaque #RGB/#RRGGBB or documented theme CSS variables (`--chart-1..8`, `--viz-series-1..6`, semantic tokens). */
export type ChartColors = Record<string, string>;

export type PointAnnotation = {
  kind: "point";
  id: string;
  field: string;
  label: string;
} & (
  | { at: string | number; rowId?: never }
  | { rowId: string | number; at?: never }
);

type References<Axis extends string = "y"> = {
  referenceLines?: { axis: Axis; value: number; label: string }[];
  referenceBands?: { axis: Axis; from: number; to: number; label: string }[];
  annotations?: PointAnnotation[];
  rowId?: string;
};

type LineReferences = Omit<References<"y" | "x">, "referenceLines"> & {
  referenceLines?: (
    | { axis: "y" | "x"; value: number; label: string; between?: never; fraction?: never }
    | { axis: "x"; value: string; label: string; between?: never; fraction?: never }
    | { axis: "x"; between: [string, string]; fraction?: number; label: string; value?: never }
  )[];
};

type Uncertainty<Style extends string = "bars"> = {
  lower: string;
  upper: string;
  style: Style;
  label?: string;
};

type Measures = { y: string; series?: string } | { y: [string, ...string[]]; series?: never };
type TooltipFields = { field: string; label: string }[];
type VerticalTooltip = { y: string | [string]; tooltipFields?: TooltipFields } | { tooltipFields?: never };
type SingleMeasure = { y: string | [string]; series?: never };
type MeasuredFeatures<Features> = (Measures & { [Key in keyof Features]?: never }) | (SingleMeasure & Features);
type AxisLabels = { xLabel?: string; yLabel?: string };

type Cartesian = AxisLabels & {
  x: string;
  showValues?: boolean;
  showLegend?: boolean;
  startAtZero?: boolean;
  yDomain?: Domain;
  yAxisPosition?: "left" | "right";
  valueDecimals?: number;
};

export type LineSpec = Cartesian & VerticalTooltip & MeasuredFeatures<LineReferences & { uncertainty?: Uncertainty<"bars" | "band"> }> & {
  type: "line";
  xScale?: "linear" | "log";
  yScale?: "linear" | "log";
  xDomain?: Domain;
  colors?: ChartColors;
  valueFormat?: ValueFormat;
};

export type AreaSpec = Cartesian & VerticalTooltip & MeasuredFeatures<References> & {
  type: "area";
  yScale?: "linear" | "log";
  colors?: ChartColors;
  valueFormat?: ValueFormat;
};

export type StackedAreaSpec = Cartesian & Measures & {
  type: "stackedArea";
  colors?: ChartColors;
  valueFormat?: ValueFormat;
};

type BarOptions = { sortOrder?: SortOrder; colors?: ChartColors };
type HorizontalMeasures = { x: string; series?: string } | { x: [string, ...string[]]; series?: never };
type HorizontalSingleMeasure = { x: string | [string]; series?: never };
type HorizontalMeasuredFeatures<Features> = (HorizontalMeasures & { [Key in keyof Features]?: never }) | (HorizontalSingleMeasure & Features);
type HorizontalCartesian = Omit<Cartesian, "x" | "yDomain"> & { y: string; xDomain?: Domain };

export type BarSpec = BarOptions & { valueFormat?: ValueFormat } & (
  | (Cartesian & MeasuredFeatures<References & { uncertainty?: Uncertainty }> & VerticalTooltip & { type: "bar" })
  | (HorizontalCartesian & HorizontalMeasuredFeatures<References<"x"> & { uncertainty?: Uncertainty }> & ({ tooltipFields?: TooltipFields; x: string | [string] } | { tooltipFields?: never }) & { type: "horizontalBar" })
);

export type StackedBarSpec = BarOptions & { valueFormat?: ValueFormat } & (
  | (Cartesian & Measures & { type: "stackedBar" })
  | (HorizontalCartesian & HorizontalMeasures & { type: "horizontalStackedBar" })
);

export type NormalizedBarSpec = BarOptions & (
  | (Cartesian & Measures & { type: "stackedBar100" })
  | (HorizontalCartesian & HorizontalMeasures & { type: "horizontalStackedBar100" })
);

export type SparklineSpec = Cartesian & Measures & { type: "sparkline"; valueFormat?: ValueFormat };

export type ScatterSpec = AxisLabels & (
  | ({ series?: never } & References<"y" | "x"> & { uncertainty?: Uncertainty })
  | ({ series?: string } & { [Key in keyof References | "uncertainty"]?: never })
) & {
  type: "scatter";
  fit?: "linear" | "quadratic";
  x: string;
  y: string;
  startAtZero?: boolean;
  xScale?: "linear" | "log";
  yScale?: "linear" | "log";
  xDomain?: Domain;
  yDomain?: Domain;
  yAxisPosition?: "left" | "right";
  colors?: ChartColors;
  valueFormat?: ValueFormat;
};

export type PieSpec = {
  type: "pie";
  category: string;
  value: string;
  innerRadius?: number;
  showValues?: boolean;
  showLegend?: boolean;
  currency?: string;
  valueDecimals?: number;
  colors?: ChartColors;
  valueFormat?: ValueFormat;
} & ({ centerValue?: number | string; centerLabel?: never } | { centerValue: number | string; centerLabel?: string });

export type HistogramSpec = AxisLabels & {
  type: "histogram";
  showValues?: boolean;
  showLegend?: boolean;
} & (
  | { input: "raw"; x: string; y?: never; binLayout?: never; statistic?: never }
  | { input: "binned"; x: { lower: string; upper: string; label: string }; y: string; binLayout?: "equal" | "proportional"; statistic?: "count" | "frequency" | "density" }
);

export type WaterfallSpec = AxisLabels & { type: "waterfall"; x: string; y: string; beginning: number; ending?: number; valueFormat?: ValueFormat };
export type HeatmapSpec = AxisLabels & { tooltipFields?: TooltipFields; type: "heatmap"; x: string; y: string; value: string; xOrder?: (string | number)[]; yOrder?: (string | number)[]; colorDomain?: Domain; hideMissingCells?: boolean; showValues?: boolean; missingValues?: "gap"; valueFormat?: ValueFormat };
export type RankingSpec = { type: "leaderboard" | "rankedList"; category: string; value: string; sortOrder?: SortOrder; valueFormat?: ValueFormat };
export type FunnelSpec = { type: "funnel"; category: string; value: string; valueFormat?: ValueFormat };
export type BoxPlotSpec = AxisLabels & { type: "boxPlot"; x: string; y: string; yAxisPosition?: "left" | "right"; whiskers?: "tukey" | "minMax" | { percentiles: Domain } };
export type SankeySpec = { type: "sankey"; stages: [string, string] | [string, string, string] | [string, string, string, string]; value: string; colorByColumn?: false };

export type StandardChartSpec =
  | LineSpec | AreaSpec | StackedAreaSpec | BarSpec | StackedBarSpec | NormalizedBarSpec
  | SparklineSpec | ScatterSpec | PieSpec | HistogramSpec | WaterfallSpec | HeatmapSpec
  | RankingSpec | FunnelSpec | BoxPlotSpec | SankeySpec;

export type ChartData =
  | { columns?: never; rows: Record<string, Scalar>[] }
  | { columns: [string, ...string[]]; rows: Scalar[][] };

export type SingleChart = ChartData & {
  id: string;
  title: string;
  spec: StandardChartSpec;
  showHeader?: boolean;
  description?: string | null;
  summary?: string | null;
  height?: number | null;
};

export type Comparison = { charts: [SingleChart, SingleChart] | [SingleChart, SingleChart, SingleChart] } & { [Key in keyof SingleChart]?: never };
export type ChartConfig = (SingleChart & { charts?: never }) | Comparison;

export interface VisualizeChartElement extends HTMLElement {
  config: ChartConfig | null;
}

export declare function mountChart(container: HTMLElement, config: ChartConfig): VisualizeChartElement;

export interface WidgetSnapshot {
  modelContent?: JsonValue;
  privateContent?: JsonValue;
}

export interface VisualizeStateHost {
  widgetState: WidgetSnapshot | null;
  setWidgetState(next: WidgetSnapshot): Promise<void>;
  sendFollowUpMessage?(payload: { prompt: string; title?: string }): Promise<void>;
}

export type VisualizeWindow = Window & { openai?: VisualizeStateHost };
export type WidgetGlobalsEvent = CustomEvent<{ globals: { widgetState?: WidgetSnapshot | null } }>;
