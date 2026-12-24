import React from 'react';
import schoolImage from '../assets/images/BG.jpg';
import '../styles/homePageSections.css';

function approvedHttpsUrl(value) {
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password
      ? url.href
      : null;
  } catch {
    return null;
  }
}

function DownloadCard({ title, format, description, label, url }) {
  return (
    <article className="sts-public-download-card">
      <p className="sts-public-format">{format}</p>
      <h3>{title}</h3>
      <p>{description}</p>
      {url ? (
        <a className="sts-public-download-action" href={url}>{label}</a>
      ) : (
        <button type="button" className="sts-public-download-action" disabled>
          {label} – Coming soon
        </button>
      )}
    </article>
  );
}

export default function HomePageSections() {
  const androidUrl = approvedHttpsUrl(process.env.REACT_APP_ANDROID_DOWNLOAD_URL);
  const iosUrl = approvedHttpsUrl(process.env.REACT_APP_IOS_INSTALL_URL);

  return (
    <>
      <main className="sts-public-additions">
        <section className="sts-public-section" aria-labelledby="sts-public-school-title">
          <div className="sts-public-inner sts-public-school">
            <img className="sts-public-school-image" src={schoolImage}
              alt="Saint Therese School building" loading="lazy" />
            <div>
              <h2 id="sts-public-school-title">About Saint Therese School</h2>
              <p>Saint Therese School is the partner school of Theresian's Quest, a learning project designed to support primary students in Mathematics.</p>
              <p>Through the gamified learning system, students can practice lessons, while parents and teachers can monitor their learning progress.</p>
            </div>
          </div>
        </section>
        <section className="sts-public-section sts-public-accent" aria-labelledby="sts-public-game-title">
          <div className="sts-public-inner">
            <h2 id="sts-public-game-title">About Theresian's Quest</h2>
            <p>Theresian's Quest is a gamified Mathematics adventure learning system for Grades 1–6 students of Saint Therese School.</p>
            <div className="sts-public-features">
              <article><h3>Interactive Learning</h3><p>Explore the game story, practice Mathematics, and complete learning challenges.</p></article>
              <article><h3>AI-Driven NPCs</h3><p>Get guided hints and explanations from virtual tutors.</p></article>
              <article><h3>Progress Monitoring</h3><p>Parents and teachers can monitor students' academic progress through the website.</p></article>
            </div>
          </div>
        </section>
        <section className="sts-public-section" id="game-downloads" aria-labelledby="sts-public-download-title">
          <div className="sts-public-inner">
            <h2 id="sts-public-download-title">Download Theresian's Quest</h2>
            <p>Choose the version for your mobile device.</p>
            <div className="sts-public-downloads">
              <DownloadCard title="Android" format="APK"
                description="Download the Android game package on your Android device."
                label="Download APK" url={androidUrl} />
              <DownloadCard title="iOS" format="IPA"
                description="Open the installation page in Safari on a registered iPhone. Only eligible Ad Hoc devices can install this version."
                label="Install on iPhone" url={iosUrl} />
            </div>
          </div>
        </section>
      </main>
      <footer className="sts-public-footer" aria-labelledby="sts-public-contact-title">
        <div className="sts-public-inner">
          <h2 id="sts-public-contact-title">Saint Therese School</h2>
          <dl className="sts-public-contact">
            <div><dt>Address</dt><dd>27 Aurora Drive, Vergonville Subd. Pulang Lupa, Las Pinas, Philippines, 1742</dd></div>
            <div><dt>Contact number</dt><dd>288745327</dd></div>
            <div><dt>Email</dt><dd><a href="mailto:stslp94@gmail.com">stslp94@gmail.com</a></dd></div>
          </dl>
        </div>
      </footer>
    </>
  );
}
