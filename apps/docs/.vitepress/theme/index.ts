import type { Theme } from 'vitepress';
import DefaultTheme from 'vitepress/theme';
import OxFlow from './components/OxFlow.vue';
import OxSequence from './components/OxSequence.vue';
import './custom.css';
import './diagrams.css';

export default {
  extends: DefaultTheme,
  enhanceApp({ app }) {
    app.component('OxFlow', OxFlow);
    app.component('OxSequence', OxSequence);
  },
} satisfies Theme;
