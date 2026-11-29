import type { Plugin } from "rollup"
export declare const banner: string
declare const config: {
  input: string
  output: { file: string; format: "es"; banner: string }
  external: string[]
  plugins: Plugin[]
}
export default config
