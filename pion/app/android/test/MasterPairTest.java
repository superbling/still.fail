package dev.mbui;

import java.io.File;
import java.io.IOException;
import java.math.BigInteger;
import java.nio.file.Files;
import java.security.KeyPair;
import java.security.KeyPairGenerator;
import java.security.PrivateKey;
import java.security.PublicKey;
import java.security.SecureRandom;
import java.security.UnrecoverableKeyException;
import java.security.interfaces.RSAPrivateKey;
import java.util.Arrays;
import javax.crypto.BadPaddingException;
import javax.crypto.Cipher;
import javax.crypto.IllegalBlockSizeException;

/** Plain-JVM unit test exercising production {@link MasterPair#openMaster} and {@link MasterPair#ensureMaster}. */
public final class MasterPairTest {
    private static void must(boolean ok, String msg) {
        if (!ok) throw new AssertionError(msg);
    }

    private static KeyPair rsaPair() throws Exception {
        KeyPairGenerator gen = KeyPairGenerator.getInstance("RSA");
        // 1024-bit fixture keys keep CI fast (OAEP-SHA256 fits 32-byte AES keys); production generateMasterKeyPair uses 2048.
        gen.initialize(1024);
        return gen.generateKeyPair();
    }

    private static byte[] wrapWith(PublicKey personPub, byte[] aesKey) throws Exception {
        Cipher wrap = Cipher.getInstance("RSA/ECB/OAEPPadding");
        wrap.init(Cipher.ENCRYPT_MODE, personPub, MasterPair.OAEP);
        return wrap.doFinal(aesKey);
    }

    private static byte[] unwrapWith(PrivateKey personPriv, byte[] wrapped) throws Exception {
        Cipher unwrap = Cipher.getInstance("RSA/ECB/OAEPPadding");
        unwrap.init(Cipher.DECRYPT_MODE, personPriv, MasterPair.OAEP);
        return unwrap.doFinal(wrapped);
    }

    private static MasterPair.PairKeystore fakeKs(
            KeyPair person,
            Exception certErr,
            Exception unwrapErr,
            byte[] unwrappedOverride,
            int[] unwrapCalls) {
        return new MasterPair.PairKeystore() {
            @Override
            public PublicKey readPersonCertPublicKey() throws Exception {
                if (certErr != null) throw certErr;
                if (person == null) {
                    throw new MasterPair.PermanentInvalidationException(
                            MasterPair.PairFailure.PERSON_KEY_MISSING, "PERSON key missing");
                }
                return person.getPublic();
            }

            @Override
            public byte[] unwrapAesKey(byte[] wrapped) throws Exception {
                if (unwrapCalls != null) unwrapCalls[0]++;
                if (unwrapErr != null) throw unwrapErr;
                if (unwrappedOverride != null) return unwrappedOverride.clone();
                return unwrapWith(person.getPrivate(), wrapped);
            }
        };
    }

    private static MasterPair.WriteKeystore fakeWriteKs(
            KeyPair person,
            boolean regenerated,
            Exception err,
            KeyPair generatedMaster) {
        return new MasterPair.WriteKeystore() {
            @Override
            public MasterPair.PersonKeyResult ensurePersonKey(MasterPair.ThrowingRunnable clearMaster) throws Exception {
                if (err != null) throw err;
                if (regenerated) clearMaster.run();
                return new MasterPair.PersonKeyResult(person.getPublic(), regenerated);
            }

            @Override
            public KeyPair generateMasterKeyPair() throws Exception {
                return generatedMaster != null ? generatedMaster : rsaPair();
            }
        };
    }

    private static void deleteTree(File f) {
        File[] kids = f.listFiles();
        if (kids != null) for (File k : kids) deleteTree(k);
        f.delete();
    }

    public static void main(String[] args) throws Exception {
        KeyPair pairA = rsaPair();
        KeyPair pairB = rsaPair();
        KeyPair person1 = rsaPair();
        KeyPair person2 = rsaPair();
        byte[] personHash1 = MasterPair.sha256(person1.getPublic().getEncoded());
        byte[] personHash2 = MasterPair.sha256(person2.getPublic().getEncoded());

        byte[] pubA = pairA.getPublic().getEncoded();
        byte[] privA = pairA.getPrivate().getEncoded();
        byte[] pubB = pairB.getPublic().getEncoded();
        byte[] privB = pairB.getPrivate().getEncoded();
        SecureRandom rng = new SecureRandom();
        byte[] aesKeyA = new byte[32];
        byte[] ivA = new byte[MasterPair.IV_LEN];
        rng.nextBytes(aesKeyA);
        rng.nextBytes(ivA);
        byte[] aesKeyB = new byte[32];
        byte[] ivB = new byte[MasterPair.IV_LEN];
        rng.nextBytes(aesKeyB);
        rng.nextBytes(ivB);

        byte[] wrappedA = wrapWith(person1.getPublic(), aesKeyA);
        byte[] ctA = MasterPair.encryptPrivate(privA, aesKeyA, ivA, MasterPair.aadV2(pubA, personHash1));
        byte[] privBlobA = MasterPair.encodePrivBlob(wrappedA, ivA, ctA);
        byte[] bundleA = MasterPair.encodePair(personHash1, pubA, privBlobA);

        byte[] wrappedB = wrapWith(person2.getPublic(), aesKeyB);
        byte[] ctB = MasterPair.encryptPrivate(privB, aesKeyB, ivB, MasterPair.aadV2(pubB, personHash2));
        byte[] privBlobB = MasterPair.encodePrivBlob(wrappedB, ivB, ctB);
        byte[] bundleB = MasterPair.encodePair(personHash2, pubB, privBlobB);

        // 1. Round-trip + non-CRT RSAPrivateKey check + classification matrix (incl. PERSON_KEY_MISSING).
        MasterPair.ParsedPair parsed = MasterPair.parsePair(bundleA);
        must(Arrays.equals(parsed.personPubSha256, personHash1), "personPubSha256 mismatch");
        must(Arrays.equals(parsed.pubBytes, pubA), "pubBytes mismatch");
        PrivateKey opened = MasterPair.decryptPrivate(
                MasterPair.parsePrivBlob(parsed.privBlob), aesKeyA.clone(), MasterPair.aadV2(parsed.pubBytes, parsed.personPubSha256));
        RSAPrivateKey crt = (RSAPrivateKey) opened;
        RSAPrivateKey nonCrt = new RSAPrivateKey() {
            @Override public BigInteger getPrivateExponent() { return crt.getPrivateExponent(); }
            @Override public BigInteger getModulus() { return crt.getModulus(); }
            @Override public String getAlgorithm() { return "RSA"; }
            @Override public String getFormat() { return null; }
            @Override public byte[] getEncoded() { return null; }
        };
        must(MasterPair.modulusMatches(pairA.getPublic(), nonCrt), "non-CRT RSAPrivateKey must be accepted");
        must(!MasterPair.modulusMatches(pairB.getPublic(), nonCrt), "mismatched modulus must be rejected");
        must(MasterPair.isPermanentPairFailure(MasterPair.PairFailure.PARSE_ERROR), "PARSE_ERROR permanent");
        must(MasterPair.isPermanentPairFailure(MasterPair.PairFailure.PERSON_KEY_MISSING), "PERSON_KEY_MISSING permanent");
        must(MasterPair.isPermanentPairFailure(MasterPair.PairFailure.PERSON_HASH_MISMATCH), "PERSON_HASH_MISMATCH permanent");
        must(MasterPair.isPermanentPairFailure(MasterPair.PairFailure.GCM_AUTH_FAILED), "GCM_AUTH_FAILED permanent");
        must(MasterPair.isPermanentPairFailure(MasterPair.PairFailure.MODULUS_MISMATCH), "MODULUS_MISMATCH permanent");
        must(!MasterPair.isPermanentPairFailure(MasterPair.PairFailure.TRANSIENT_OR_KEYSTORE), "TRANSIENT non-permanent");

        File dir = Files.createTempDirectory("master-pair-test-").toFile();
        try {
            File pairFile = new File(dir, "master.pair");
            File legacyPriv = new File(dir, "master.priv");
            File legacyPub = new File(dir, "master.pub");
            File sealedFile = new File(dir, "deadbeef01");

            // 2. PERSON_KEY_MISSING (getKey == null) throws PermanentInvalidationException(PERSON_KEY_MISSING) without deleting yet.
            MasterPair.keepAtomic(pairFile, bundleA);
            mustPermanent(pairFile, legacyPub, legacyPriv,
                    fakeKs(null, null, null, null, null), MasterPair.PairFailure.PERSON_KEY_MISSING, false);

            // 3. Read AND write transient failures (UnrecoverableKeyException, cert==null metadata error, IllegalBlockSizeException,
            //    BadPaddingException) preserve master.pair and recover cleanly once Keystore returns.
            for (Exception transientErr : new Exception[] {
                    new UnrecoverableKeyException("keystore busy"),
                    new IllegalStateException("PERSON certificate unavailable")}) {
                boolean sawRead = false;
                try {
                    MasterPair.openMaster(pairFile, legacyPub, legacyPriv, fakeKs(person1, transientErr, null, null, null));
                } catch (Exception e) {
                    must(!(e instanceof MasterPair.PermanentInvalidationException), "read transient err must not be permanent");
                    sawRead = (e == transientErr);
                }
                must(sawRead && pairFile.exists(), "read transient err must preserve master.pair");

                boolean sawWrite = false;
                try {
                    MasterPair.ensureMaster(pairFile, legacyPub, legacyPriv, fakeWriteKs(person1, false, transientErr, pairB));
                } catch (Exception e) {
                    sawWrite = (e == transientErr);
                }
                must(sawWrite && Arrays.equals(Files.readAllBytes(pairFile.toPath()), bundleA),
                        "write transient err must preserve master.pair");
            }
            for (Exception transientUnwrap : new Exception[] {
                    new IllegalBlockSizeException("TEE busy"),
                    new BadPaddingException("transient keystore error")}) {
                boolean sawSame = false;
                try {
                    MasterPair.openMaster(pairFile, legacyPub, legacyPriv, fakeKs(person1, null, transientUnwrap, null, null));
                } catch (Exception e) {
                    must(!(e instanceof MasterPair.PermanentInvalidationException), "transient unwrap must not be permanent");
                    sawSame = (e == transientUnwrap);
                }
                must(sawSame && pairFile.exists(), "transient unwrap must preserve master.pair");
            }
            // Once Keystore recovers, old V2 bundleA still decrypts cleanly.
            PrivateKey afterTransient = MasterPair.openMaster(pairFile, legacyPub, legacyPriv, fakeKs(person1, null, null, null, null));
            must(MasterPair.modulusMatches(pairA.getPublic(), afterTransient), "master.pair must survive transient errors");

            // 4. The four file-deleting deterministic proofs DO delete master.pair and throw PermanentInvalidationException.
            Files.write(pairFile.toPath(), Arrays.copyOf(bundleA, 10));
            mustPermanent(pairFile, legacyPub, legacyPriv,
                    fakeKs(person1, null, null, null, null), MasterPair.PairFailure.PARSE_ERROR, true);
            MasterPair.keepAtomic(pairFile, bundleA);
            mustPermanent(pairFile, legacyPub, legacyPriv,
                    fakeKs(person2, null, null, null, null), MasterPair.PairFailure.PERSON_HASH_MISMATCH, true);
            MasterPair.keepAtomic(pairFile, bundleA);
            mustPermanent(pairFile, legacyPub, legacyPriv,
                    fakeKs(person1, null, null, aesKeyB, null), MasterPair.PairFailure.GCM_AUTH_FAILED, true);
            MasterPair.keepAtomic(pairFile, MasterPair.encodePair(personHash1, pubB, privBlobA));
            mustPermanent(pairFile, legacyPub, legacyPriv,
                    fakeKs(person1, null, null, null, null), MasterPair.PairFailure.GCM_AUTH_FAILED, true);
            byte[] badModCt = MasterPair.encryptPrivate(privA, aesKeyA, ivA, MasterPair.aadV2(pubB, personHash1));
            MasterPair.keepAtomic(pairFile, MasterPair.encodePair(personHash1, pubB, MasterPair.encodePrivBlob(wrappedA, ivA, badModCt)));
            mustPermanent(pairFile, legacyPub, legacyPriv,
                    fakeKs(person1, null, null, null, null), MasterPair.PairFailure.MODULUS_MISMATCH, true);

            // 5. Mixed state (both master.pair and legacy files exist): openMaster and ensureMaster prefer master.pair.
            byte[] legacyCt = MasterPair.encryptPrivate(privA, aesKeyA, ivA, MasterPair.MASTER_AAD_V1);
            byte[] legacyBlob = MasterPair.encodePrivBlob(wrappedA, ivA, legacyCt);
            MasterPair.keepAtomic(pairFile, bundleB);
            MasterPair.keepAtomic(legacyPriv, legacyBlob);
            MasterPair.keepAtomic(legacyPub, pubA);
            must(Arrays.equals(
                    MasterPair.ensureMaster(pairFile, legacyPub, legacyPriv, fakeWriteKs(person2, false, null, pairA)).getEncoded(),
                    pubB), "ensureMaster must prefer master.pair over legacy files");
            must(MasterPair.modulusMatches(pairB.getPublic(),
                    MasterPair.openMaster(pairFile, legacyPub, legacyPriv, fakeKs(person2, null, null, null, null))),
                    "openMaster must prefer master.pair over legacy files");
            pairFile.delete();
            legacyPub.delete();
            legacyPriv.delete();

            // 6. Legacy master.priv without master.pub AND NO sealed files: ensureMaster rebuilds cleanly.
            MasterPair.keepAtomic(legacyPriv, legacyBlob);
            Files.write(new File(dir, "stale.tmp").toPath(), new byte[] {1}); // .tmp ignored
            PublicKey rebuilt = MasterPair.ensureMaster(pairFile, legacyPub, legacyPriv, fakeWriteKs(person1, false, null, pairB));
            must(Arrays.equals(rebuilt.getEncoded(), pubB) && pairFile.exists() && !legacyPriv.exists(),
                    "legacy priv-only without sealed files must rebuild cleanly");
            pairFile.delete();
            new File(dir, "stale.tmp").delete();

            // 7. Legacy master.priv without master.pub (and with corrupt master.pub) WITH sealed file present:
            //    ensureMaster refuses overwrite; openMaster survives transient IllegalBlockSizeException;
            //    then openMaster auto-recovers master.pair in 1 unwrap, cleans legacy files, and restart reads master.pair.
            Files.write(sealedFile.toPath(), new byte[] {2, 1, 0});
            MasterPair.keepAtomic(legacyPriv, legacyBlob);
            mustEnsureRefuses(pairFile, legacyPub, legacyPriv, fakeWriteKs(person1, false, null, pairB));
            must(legacyPriv.exists(), "ensureMaster must keep master.priv when sealed files exist");

            Files.write(legacyPub.toPath(), new byte[] {1, 2, 3, 4}); // corrupt master.pub
            mustEnsureRefuses(pairFile, legacyPub, legacyPriv, fakeWriteKs(person1, false, null, pairB));
            IllegalBlockSizeException legacyTransient = new IllegalBlockSizeException("TEE busy");
            boolean sawLegacyTransient = false;
            try {
                MasterPair.openMaster(pairFile, legacyPub, legacyPriv, fakeKs(person1, null, legacyTransient, null, null));
            } catch (Exception e) {
                must(!(e instanceof MasterPair.PermanentInvalidationException), "legacy transient must not be permanent");
                sawLegacyTransient = (e == legacyTransient);
            }
            must(sawLegacyTransient && legacyPriv.exists() && legacyPub.exists(),
                    "legacy transient IllegalBlockSizeException must preserve legacy files");

            int[] unwraps = new int[1];
            PrivateKey recovered = MasterPair.openMaster(
                    pairFile, legacyPub, legacyPriv, fakeKs(person1, null, null, null, unwraps));
            must(MasterPair.modulusMatches(pairA.getPublic(), recovered), "legacy recovery must yield pairA private key");
            must(unwraps[0] == 1 && pairFile.exists() && !legacyPriv.exists() && !legacyPub.exists(),
                    "legacy recovery must commit master.pair in 1 unwrap and remove legacy files");
            PrivateKey afterRestart = MasterPair.openMaster(pairFile, legacyPub, legacyPriv, fakeKs(person1, null, null, null, null));
            must(MasterPair.modulusMatches(pairA.getPublic(), afterRestart), "restarted openMaster must read recovered pairA");
            sealedFile.delete();

            // 8. Atomic commit with independent bundleB & interrupted .tmp simulation.
            MasterPair.keepAtomic(pairFile, bundleA);
            File tmp = new File(dir, "master.pair.tmp");
            Files.write(tmp.toPath(), new byte[] {1, 2, 3, 4});
            must(Arrays.equals(Files.readAllBytes(pairFile.toPath()), bundleA), "partial .tmp must leave committed master.pair intact");
            MasterPair.keepAtomic(pairFile, bundleB);
            must(!tmp.exists(), "rename must consume .tmp");
            PrivateKey openedB = MasterPair.openMaster(pairFile, legacyPub, legacyPriv, fakeKs(person2, null, null, null, null));
            must(MasterPair.modulusMatches(pairB.getPublic(), openedB), "bundleB must decrypt independently to pairB");

            // 9. clearMasterFiles throws IOException when a stale file cannot be deleted.
            File blockerDir = Files.createTempDirectory("master-clear-fail-").toFile();
            try {
                File nonEmptyPairDir = new File(blockerDir, "master.pair");
                must(nonEmptyPairDir.mkdir(), "mkdir blocker");
                Files.write(new File(nonEmptyPairDir, "child").toPath(), new byte[] {9});
                boolean threwIo = false;
                try {
                    MasterPair.clearMasterFiles(nonEmptyPairDir, new File(blockerDir, "master.pub"), new File(blockerDir, "master.priv"));
                } catch (IOException e) {
                    threwIo = true;
                }
                must(threwIo && nonEmptyPairDir.exists(), "clearMasterFiles must throw IOException on delete failure");
            } finally {
                deleteTree(blockerDir);
            }
        } finally {
            deleteTree(dir);
        }
        System.out.println("MasterPairTest: ok");
    }

    private static void mustPermanent(
            File pairFile,
            File pubFile,
            File privFile,
            MasterPair.PairKeystore ks,
            MasterPair.PairFailure expected,
            boolean shouldDelete) throws Exception {
        boolean ok = false;
        try {
            MasterPair.openMaster(pairFile, pubFile, privFile, ks);
        } catch (MasterPair.PermanentInvalidationException e) {
            ok = (e.kind == expected);
        }
        must(ok, "expected PermanentInvalidationException(" + expected + ")");
        must(pairFile.exists() == !shouldDelete,
                "pairFile existence mismatch for " + expected + " (expected exists=" + (!shouldDelete) + ")");
    }

    private static void mustEnsureRefuses(File pairFile, File pubFile, File privFile, MasterPair.WriteKeystore writeKs) throws Exception {
        boolean threw = false;
        try {
            MasterPair.ensureMaster(pairFile, pubFile, privFile, writeKs);
        } catch (IllegalStateException e) {
            threw = e.getMessage().contains("legacy master.pub missing while master.priv exists");
        }
        must(threw, "ensureMaster must refuse overwrite when sealed files and master.priv exist");
    }
}
