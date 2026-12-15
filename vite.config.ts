import { resolve } from "node:path";

export default {
  server: {
    host: true,
    port: 5173,
  },
  build: {
    rollupOptions: {
      input: {
        main: resolve(process.cwd(), "index.html"),
        dashboard: resolve(process.cwd(), "dashboard.html"),
        customer: resolve(process.cwd(), "customer.html"),
        staff: resolve(process.cwd(), "staff.html"),
        buyer: resolve(process.cwd(), "buyer.html"),
      },
      output: {
        manualChunks(id: string) {
          if (id.includes("node_modules/@supabase")) {
            return "vendor-supabase";
          }
          return undefined;
        },
      },
    },
  },
};
