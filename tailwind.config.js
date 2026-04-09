/** @type {import('tailwindcss').Config} */
export default {
  content: ["./index.html", "./src/**/*.{js,jsx}"],
  theme: {
    extend: {
      boxShadow: {
        neon: "0 0 18px rgba(34,211,238,0.35), 0 0 55px rgba(99,102,241,0.25)",
      },
      keyframes: {
        gradientShift: {
          "0%": { filter: "hue-rotate(0deg)" },
          "50%": { filter: "hue-rotate(140deg)" },
          "100%": { filter: "hue-rotate(360deg)" },
        },
        floaty: {
          "0%, 100%": { transform: "translateY(0px)" },
          "50%": { transform: "translateY(-6px)" },
        },
      },
      animation: {
        gradientShift: "gradientShift 6s linear infinite",
        floaty: "floaty 4.5s ease-in-out infinite",
      },
    },
  },
  plugins: [],
};

