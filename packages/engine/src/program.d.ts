export const PROGRAM_MAX: number;
export function sanitizeProgram(html: string, max?: number): string;
export function programText(html: string): string;
export function programDoc(html: string, P: Record<string, any>, theme: Record<string, any>, fontData?: Record<string, { data: string; weight: string | number; style?: string }[]>, max?: number, libs?: string): string;
export function programFonts(S: any): { fam: string; files: any[] }[];
export function programSafe(W: number, H: number): { top: number; bottom: number; left: number; right: number };
