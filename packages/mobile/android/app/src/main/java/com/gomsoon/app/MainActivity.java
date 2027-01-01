package com.gomsoon.app;

import android.content.Intent;
import android.graphics.Color;
import android.os.Build;
import android.os.Bundle;
import android.view.View;
import androidx.core.graphics.Insets;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowInsetsCompat;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {

    @Override
    public void onCreate(Bundle savedInstanceState) {
        // Android brings the app back with the tap that first started it, which was handled then.
        if (savedInstanceState != null) setIntent(new Intent(this, MainActivity.class));
        registerPlugin(AppUpdatePlugin.class);
        registerPlugin(ClipboardImagePlugin.class);
        registerPlugin(PushPlugin.class);
        registerPlugin(SharePlugin.class);
        super.onCreate(savedInstanceState);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.VANILLA_ICE_CREAM) {
            fitBetweenSystemBarsAndKeyboard();
        }
    }

    // From Android 15 the window reaches behind the system bars and no longer shrinks for the keyboard,
    // so the page has to be inset here or the composer ends up underneath the keyboard.
    private void fitBetweenSystemBarsAndKeyboard() {
        View content = findViewById(android.R.id.content);
        content.setBackgroundColor(Color.rgb(23, 23, 23)); // --gm-bg in the web styles
        ViewCompat.setOnApplyWindowInsetsListener(content, (view, windowInsets) -> {
            Insets insets = windowInsets.getInsets(
                WindowInsetsCompat.Type.systemBars() | WindowInsetsCompat.Type.displayCutout() | WindowInsetsCompat.Type.ime()
            );
            view.setPadding(insets.left, insets.top, insets.right, insets.bottom);
            return WindowInsetsCompat.CONSUMED;
        });
    }
}
