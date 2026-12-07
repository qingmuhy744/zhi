plugins {
    alias(libs.plugins.android.application) apply false
    alias(libs.plugins.kotlin.compose) apply false
    alias(libs.plugins.ksp) apply false
    alias(libs.plugins.google.services) apply false
}

// AGP 9.5.3 still requests these on its build classpath. Substitute the
// patched coordinates so the dependency graph does not keep the old jars.
// commons-compress 1.27.1 requests commons-lang3 3.16.0 (GHSA-j288-q9x7-2f5v).
// httpmime 4.5.6 still resolves httpclient 4.5.6 (GHSA-7r82-7xv7-xcpj).
buildscript {
    configurations.classpath {
        resolutionStrategy.dependencySubstitution {
            substitute(module("org.bouncycastle:bcprov-jdk18on")).using(module("org.bouncycastle:bcprov-jdk18on:1.87"))
            substitute(module("org.bouncycastle:bcpkix-jdk18on")).using(module("org.bouncycastle:bcpkix-jdk18on:1.87"))
            substitute(module("org.bouncycastle:bcutil-jdk18on")).using(module("org.bouncycastle:bcutil-jdk18on:1.87"))
            substitute(module("org.bitbucket.b_c:jose4j")).using(module("org.bitbucket.b_c:jose4j:0.9.7"))
            substitute(module("org.jdom:jdom2")).using(module("org.jdom:jdom2:2.0.6.1"))
            substitute(module("org.apache.commons:commons-lang3")).using(module("org.apache.commons:commons-lang3:3.22.0"))
            substitute(module("org.apache.httpcomponents:httpclient")).using(module("org.apache.httpcomponents:httpclient:4.5.14"))
            // AGP sdk-common still requests 33.4.0-jre (GHSA-xxph-c9ww-hj94, <= 33.7.1-jre).
            substitute(module("com.google.guava:guava")).using(module("com.google.guava:guava:33.8.0-jre"))
        }
    }
    dependencies {
        classpath("org.bouncycastle:bcprov-jdk18on:1.87")
        classpath("org.bouncycastle:bcpkix-jdk18on:1.87")
        classpath("org.bouncycastle:bcutil-jdk18on:1.87")
        classpath("org.bitbucket.b_c:jose4j:0.9.7")
        classpath("org.jdom:jdom2:2.0.6.1")
        classpath("org.apache.commons:commons-lang3:3.22.0")
        classpath("org.apache.httpcomponents:httpclient:4.5.14")
        classpath("com.google.guava:guava:33.8.0-jre")
    }
}

subprojects {
    configurations.configureEach {
        resolutionStrategy.dependencySubstitution {
            substitute(module("org.bouncycastle:bcprov-jdk18on")).using(module("org.bouncycastle:bcprov-jdk18on:1.87"))
            substitute(module("org.bouncycastle:bcpkix-jdk18on")).using(module("org.bouncycastle:bcpkix-jdk18on:1.87"))
            substitute(module("org.bouncycastle:bcutil-jdk18on")).using(module("org.bouncycastle:bcutil-jdk18on:1.87"))
            // firebase-iid-interop and firebase-measurement-connector still request 18.0.0.
            // firebase-messaging 26 (BoM 35.2.0) needs ApiMetadata from basement 18.9.0.
            substitute(module("com.google.android.gms:play-services-basement")).using(module("com.google.android.gms:play-services-basement:18.9.0"))
            substitute(module("org.apache.commons:commons-lang3")).using(module("org.apache.commons:commons-lang3:3.22.0"))
            substitute(module("org.apache.httpcomponents:httpclient")).using(module("org.apache.httpcomponents:httpclient:4.5.14"))
            // Keep the app graph on the same patched Guava if a library requests an older jar.
            substitute(module("com.google.guava:guava")).using(module("com.google.guava:guava:33.8.0-jre"))
        }
    }
}
