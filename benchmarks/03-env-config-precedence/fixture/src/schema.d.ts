export interface ServiceConfig {
  server: {
    host: string;
    port: number;
    prefix: string;
  };
  features: string[];
  tag: string;
}
