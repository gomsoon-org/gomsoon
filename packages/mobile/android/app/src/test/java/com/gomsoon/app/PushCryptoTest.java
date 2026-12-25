package com.gomsoon.app;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNotEquals;
import static org.junit.Assert.assertNull;

import java.util.Arrays;
import java.util.Base64;
import org.junit.Test;

public class PushCryptoTest {

    // Made by the Mac's side: packages/daemon/src/notifications/phones.ts.
    private static final byte[] KEY = Base64.getDecoder().decode("AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=");
    private static final byte[] MESSAGE = Base64.getDecoder().decode("AAECAwQFBgcICQoLPCCiYrWA4CGvJf743IALHqH6pV2UCH1GY0WLqCxLLJDCuYyh0uEyuFSEX82opwgYznlArXr2g/oftwo5OMPVztAc5lrz8QZBPHSKTs+vLsgYqulCVkNzSN3dvuxY0Jmt69h5xoRh6Dq+PB6SaFUBX5pHQovD5QW6bd937aLGTi6bciDmlPfrcyjBaIEd+mziFtTDFRUxs2qsf8hX2vLJzrO3vjXJ3+xeh0P92v+gppu97uoCq4tTnEX/4OdR5ZfTM2yq2i399ukXdvPGmmH5pMFe2FYdIJrRUbG652For9pjA/SPxgAjBXJnmCiVMVxxiLOZVb0QqYU3S0dTq7xioWCnspwdZVALoiBOvGwa8Sc=");

    @Test
    public void readsWhatTheMacEncrypted() {
        assertEquals("{\"type\":\"dismiss\",\"ids\":[\"n-1\",\"\u00e9\"]}", PushCrypto.decrypt(KEY, MESSAGE).trim());
    }

    @Test
    public void readsNothingThatWasChangedOrMadeWithAnotherKey() {
        for (int at : new int[] { 0, 12, MESSAGE.length - 1 }) {
            byte[] changed = MESSAGE.clone();
            changed[at] ^= 1;
            assertNull(PushCrypto.decrypt(KEY, changed));
        }
        byte[] other = KEY.clone();
        other[0] ^= 1;
        assertNull(PushCrypto.decrypt(other, MESSAGE));
        assertNull(PushCrypto.decrypt(KEY, Arrays.copyOf(MESSAGE, 20)));
        assertNull(PushCrypto.decrypt(KEY, new byte[0]));
    }

    @Test
    public void makesADifferentKeyEachTime() {
        assertEquals(32, PushCrypto.newKey().length);
        assertNotEquals(Arrays.toString(PushCrypto.newKey()), Arrays.toString(PushCrypto.newKey()));
    }
}
