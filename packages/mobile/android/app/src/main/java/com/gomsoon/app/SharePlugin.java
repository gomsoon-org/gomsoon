package com.gomsoon.app;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.File;
import org.json.JSONException;

/** Hands what ShareActivity kept to the share screen, and forgets it when the user is done with it. */
@CapacitorPlugin(name = "ShareInbox")
public class SharePlugin extends Plugin {

    static final String FOLDER = "shares";

    private ShareInbox inbox() {
        return new ShareInbox(new File(getContext().getFilesDir(), FOLDER));
    }

    /** ShareActivity always brings the app to the front after keeping something. */
    @Override
    protected void handleOnResume() {
        notifyListeners("shared", new JSObject());
    }

    @PluginMethod
    public void list(PluginCall call) {
        JSArray shares = new JSArray();
        for (ShareInbox.Share share : inbox().list()) {
            JSArray files = new JSArray();
            for (ShareInbox.Item item : share.files) {
                files.put(
                    new JSObject()
                        .put("index", item.index)
                        .put("name", item.name)
                        .put("mimeType", item.mimeType)
                        .put("size", item.size)
                        .put("path", item.file.getAbsolutePath())
                );
            }
            shares.put(
                new JSObject()
                    .put("id", share.id)
                    .put("text", share.text)
                    .put("files", files)
                    .put("problems", new JSArray(share.problems))
            );
        }
        call.resolve(new JSObject().put("shares", shares));
    }

    @PluginMethod
    public void remove(PluginCall call) {
        inbox().remove(call.getString("id"), call.getInt("index", -1));
        call.resolve();
    }

    @PluginMethod
    public void clear(PluginCall call) {
        try {
            inbox().clear(call.getArray("ids", new JSArray()).<String>toList());
            call.resolve();
        } catch (JSONException e) {
            call.reject("Expected a list of ids");
        }
    }
}
