/** qrcode-svg 没有官方类型，这里补一个最小声明（只用到 content/尺寸/颜色/ecl + svg()） */
declare module 'qrcode-svg' {
  interface QrCodeOptions {
    content: string;
    padding?: number;
    width?: number;
    height?: number;
    color?: string;
    background?: string;
    ecl?: 'L' | 'M' | 'Q' | 'H';
    join?: boolean;
    container?: string;
    pretty?: boolean;
    swap?: boolean;
    xmlDeclaration?: boolean;
  }
  export default class QRCode {
    constructor(options: QrCodeOptions | string);
    svg(): string;
    toDataUri(): string;
  }
}
