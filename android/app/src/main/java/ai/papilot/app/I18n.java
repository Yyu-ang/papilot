package ai.papilot.app;

import java.util.Locale;

/** The shell's two languages, chosen from the device locale. */
final class I18n {

    private I18n() {}

    static boolean zh() {
        return Locale.getDefault().getLanguage().startsWith("zh");
    }

    static String tr(String en, String zhText) {
        return zh() ? zhText : en;
    }
}
