import { useEffect, useRef, useState } from "react";
import Link from "@/components/ui/Link";
import { useStore } from "@/context";
import {
  Landmark,
  ArrowRight,
  CalendarCheck,
  Ticket,
  ShieldCheck,
  Search,
  Printer,
  Users,
  Building2,
  Clock,
  Phone,
  Mail,
  MapPin,
  LogIn,
} from "lucide-react";
import heroVideoA from "@/video/gemini_generated_video_970c20eb.mp4";
import heroVideoB from "@/video/gemini_generated_video_fd34d4f9.mp4";

// Where a signed-in user's "Go to portal" button leads.
const PORTAL_PATHS = {
  ADMIN: "/admin",
  OFFICER: "/officer/appointments",
  CITIZEN: "/citizen/book",
};

const NAV_LINKS = [
  { href: "#top", label: "Home" },
  { href: "#services", label: "Services" },
  { href: "#contact", label: "Contact Us" },
];


const FEATURES = [
  {
    icon: CalendarCheck,
    title: "Book Online",
    text: "Choose a department, a service and an open time slot from your phone, without visiting the office first.",
  },
  {
    icon: Printer,
    title: "Printable Appointment Slip",
    text: "Every booking gets a reference number and a slip you can print or show at the desk.",
  },
  {
    icon: Ticket,
    title: "Live Desk Queue",
    text: "On the day, you get a token number and can follow the queue until it is your turn.",
  },
  {
    icon: Search,
    title: "Track Your Booking",
    text: "See whether your appointment is pending, approved or rejected at any time.",
  },
  {
    icon: Users,
    title: "One Place for Everyone",
    text: "Citizens, department officers and administrators each get a portal made for their work.",
  },
  {
    icon: ShieldCheck,
    title: "Audit Trail",
    text: "Every approval and rejection is recorded, so decisions are transparent and accountable.",
  },
];

const STEPS = [
  { title: "Create an account", text: "Sign up as a citizen with your name and Ethiopian phone number." },
  { title: "Book a service", text: "Pick the department, the service and a time that suits you." },
  { title: "Get served", text: "Arrive at your time, take your token and be served at the desk." },
];

// Shown until the departments are loaded from the server.
const FALLBACK_DEPARTMENTS = [
  "Kebele Administration & Vital Events",
  "Land Administration & Cadastre",
  "Trade, Industry & Enterprise",
  "Revenue & Tax Administration",
  "Social Welfare & Labor",
  "Health Office",
];

// The hero plays these one after another, then starts again.
const HERO_VIDEOS = [heroVideoA, heroVideoB];

/**
 * Hero video: plays each clip in turn, then starts again.
 * Browsers only autoplay muted video, so the sound turns on at the visitor's first click, tap or
 * key press anywhere on the page (the first moment a browser allows sound).
 */
function HeroVideos() {
  const videoRefs = useRef([]);
  const [active, setActive] = useState(0);
  const [soundOn, setSoundOn] = useState(false);
  // Visitors who ask for reduced motion see a still first frame.
  const [reducedMotion] = useState(
    () => typeof window !== "undefined" && window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );

  // Turn the sound on at the first interaction with the page.
  useEffect(() => {
    if (soundOn) return undefined;
    const enable = () => setSoundOn(true);
    const events = ["pointerdown", "keydown", "touchstart"];
    events.forEach((e) => document.addEventListener(e, enable, { once: true, passive: true }));
    return () => events.forEach((e) => document.removeEventListener(e, enable));
  }, [soundOn]);

  // Start the active clip from the beginning; pause the others.
  useEffect(() => {
    videoRefs.current.forEach((video, i) => {
      if (!video) return;
      if (i === active && !reducedMotion) {
        video.currentTime = 0;
        video.play().catch(() => {}); // autoplay refused: the first frame stays visible
      } else {
        video.pause();
      }
    });
  }, [active, reducedMotion]);

  // Apply the sound setting without restarting the clip.
  useEffect(() => {
    videoRefs.current.forEach((video, i) => {
      if (!video) return;
      video.muted = !soundOn;
      if (soundOn && i === active && !reducedMotion && video.paused) {
        video.play().catch(() => {
          video.muted = true; // the browser refused sound: keep playing silently
          video.play().catch(() => {});
        });
      }
    });
  }, [soundOn, active, reducedMotion]);

  return (
    <div className="lp-hero-media">
      {HERO_VIDEOS.map((src, i) => (
        <video
          key={src}
          ref={(el) => (videoRefs.current[i] = el)}
          className={`lp-hero-video${i === active ? " is-active" : ""}`}
          src={src}
          muted
          playsInline
          preload={i === 0 ? "auto" : "metadata"}
          onEnded={() => setActive((i + 1) % HERO_VIDEOS.length)}
          aria-hidden="true"
          tabIndex={-1}
        />
      ))}
      <div className="lp-hero-shade" aria-hidden="true" />
    </div>
  );
}

export default function LandingPage() {
  const currentUser = useStore((state) => state.currentUser);
  const departments = useStore((state) => state.departments);
  const [scrolled, setScrolled] = useState(false);

  useEffect(() => {
    const onScroll = () => setScrolled(window.scrollY > 8);
    onScroll();
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => window.removeEventListener("scroll", onScroll);
  }, []);

  const portalPath = currentUser?.role ? PORTAL_PATHS[currentUser.role] : null;
  const departmentNames = (departments || [])
    .filter((d) => d && d.name && d.isActive !== false)
    .map((d) => d.name);
  const shownDepartments = departmentNames.length ? departmentNames : FALLBACK_DEPARTMENTS;


  return (
    <div className="landing">
      {/* ===================== HEADER ===================== */}
      <header className={`lp-header${scrolled ? " is-scrolled" : ""}`}>
        <div className="lp-container lp-container--wide">
          {/* One row: brand · page links · Login / Sign Up */}
          <div className="lp-header-top">
            <a href="#top" className="lp-brand">
              <span className="lp-logo-tile" aria-hidden="true">
                <Landmark />
              </span>
              <span className="lp-brand-name">WoredaCare</span>
            </a>

            <nav className="lp-nav" aria-label="Main">
              {NAV_LINKS.map((l) => (
                <a key={l.href} href={l.href} className="lp-nav-link">
                  {l.label}
                </a>
              ))}
            </nav>

            <div className="lp-header-actions">
              {portalPath ? (
                <Link href={portalPath} className="lp-btn lp-btn--primary">
                  Go to My Portal
                  <ArrowRight aria-hidden="true" />
                </Link>
              ) : (
                <>
                  <Link href="/login" className="lp-signin-link">
                    Login
                  </Link>
                  <Link href="/signup" className="lp-btn lp-btn--primary">
                    Sign Up
                  </Link>
                </>
              )}
            </div>
          </div>

        </div>
      </header>

      <main id="top">
        {/* ===================== HERO (video + buttons) ===================== */}
        <section className="lp-hero">
          {/* Page heading for screen readers; the hero itself shows only the video. */}
          <h1 className="lp-visually-hidden">WoredaCare — Woreda appointment and queue management</h1>
          <div className="lp-hero-inner">
            <div className="lp-hero-frame">
              <HeroVideos />
            </div>
            {/* Call-to-action buttons over the video (below it on phones) */}
            <div className="lp-hero-cta">
              <Link href={portalPath || "/login"} className="lp-btn lp-btn--amber lp-btn--lg">
                <LogIn aria-hidden="true" />
                {portalPath ? "Go to My Portal" : "Login"}
              </Link>
              <a href="#services" className="lp-btn lp-btn--hero-secondary lp-btn--lg">
                Explore Our Services
                <ArrowRight aria-hidden="true" />
              </a>
            </div>
          </div>
        </section>

        {/* ===================== OUR SERVICES ===================== */}
        <section id="services" className="lp-section">
          <div className="lp-container">
            <div className="lp-section-head">
              <span className="lp-eyebrow">Our Services</span>
              <h2 className="lp-section-title">Everything you need to get served on time</h2>
            </div>
            <div className="lp-feature-grid">
              {FEATURES.map(({ icon: Icon, title, text }) => (
                <article key={title} className="lp-feature">
                  <span className="lp-feature-icon" aria-hidden="true">
                    <Icon />
                  </span>
                  <h3>{title}</h3>
                  <p>{text}</p>
                </article>
              ))}
            </div>
          </div>
        </section>

        {/* ===================== HOW IT WORKS ===================== */}
        <section id="how-it-works" className="lp-section lp-section--white">
          <div className="lp-container">
            <div className="lp-section-head">
              <span className="lp-eyebrow">How It Works</span>
              <h2 className="lp-section-title">Three steps from home to the desk</h2>
            </div>
            <ol className="lp-steps">
              {STEPS.map((s, i) => (
                <li key={s.title} className="lp-step">
                  <span className="lp-step-num">{i + 1}</span>
                  <h3>{s.title}</h3>
                  <p>{s.text}</p>
                </li>
              ))}
            </ol>
          </div>
        </section>

        {/* ===================== DEPARTMENTS ===================== */}
        <section id="departments" className="lp-section">
          <div className="lp-container">
            <div className="lp-section-head">
              <span className="lp-eyebrow">Departments</span>
              <h2 className="lp-section-title">Book with any Woreda department</h2>
            </div>
            <ul className="lp-dept-grid">
              {shownDepartments.map((name) => (
                <li key={name} className="lp-dept">
                  <Building2 aria-hidden="true" />
                  <span>{name}</span>
                </li>
              ))}
            </ul>
          </div>
        </section>

        {/* ===================== CTA ===================== */}
        {!portalPath && (
          <section className="lp-cta-wrap">
            <div className="lp-container">
              <div className="lp-cta">
                <div>
                  <h2>Ready to book your first appointment?</h2>
                  <p>Create a citizen account in under a minute.</p>
                </div>
                <div className="lp-cta-actions">
                  <Link href="/signup" className="lp-btn lp-btn--amber lp-btn--lg">
                    Sign Up
                    <ArrowRight aria-hidden="true" />
                  </Link>
                  <Link href="/login" className="lp-btn lp-btn--outline-light lp-btn--lg">
                    Sign In
                  </Link>
                </div>
              </div>
            </div>
          </section>
        )}
      </main>

      {/* ===================== FOOTER ===================== */}
      <footer id="contact" className="lp-footer">
        <div className="lp-container lp-footer-grid">
          <div className="lp-footer-brand">
            <div className="lp-brand">
              <span className="lp-logo-tile" aria-hidden="true">
                <Landmark />
              </span>
              <span className="lp-brand-name">WoredaCare</span>
            </div>
            <p>Transparent, queue-free appointments across all Woreda departments.</p>
          </div>
          <div>
            <h3>Working Hours</h3>
            <p className="lp-footer-line">
              <Clock aria-hidden="true" />
              Mon – Fri · 08:30 – 12:30, 13:30 – 17:30
            </p>
          </div>
          <div>
            <h3>Contact</h3>
            <p className="lp-footer-line">
              <Phone aria-hidden="true" />
              Hotline 9840
            </p>
            <p className="lp-footer-line">
              <Mail aria-hidden="true" />
              support@woreda.gov.et
            </p>
            <p className="lp-footer-line">
              <MapPin aria-hidden="true" />
              Woreda Administration Complex, Addis Ababa
            </p>
          </div>
        </div>
        <div className="lp-container lp-footer-bottom">
          <span>© 2026 Woreda Booking &amp; Appointment Management System</span>
          <span className="lp-footer-badge">
            <ShieldCheck aria-hidden="true" />
            RBAC Protected
          </span>
        </div>
      </footer>
    </div>
  );
}
