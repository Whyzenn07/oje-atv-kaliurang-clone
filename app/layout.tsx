import type { Metadata, Viewport } from "next";
import { Manrope, Montserrat } from "next/font/google";
import { CONTACT, JEEP_PACKAGES, SITE_ASSETS, SITE_URL } from "@/lib/constants";
import "./globals.css";

const manrope = Manrope({
  subsets: ["latin"],
  variable: "--font-manrope",
  display: "swap",
});

const montserrat = Montserrat({
  subsets: ["latin"],
  variable: "--font-montserrat",
  display: "swap",
});

export const viewport: Viewport = {
  themeColor: "#b51b41",
  width: "device-width",
  initialScale: 1,
  maximumScale: 5,
};

const googleVerification = process.env.NEXT_PUBLIC_GOOGLE_SITE_VERIFICATION?.trim();

export const metadata: Metadata = {
  title: "Wisata Tour Merapi – Lava Tour Jeep Jogja | Wisata Merapi",
  description: `Wisata tour Merapi naik Jeep 4x4: Lava Tour ke Bunker Kaliadem, Petilasan Mbah Maridjan, Batu Alien & Kali Kuning. 6 paket mulai Rp 450.000 per Jeep, booking online. Hubungi ${CONTACT.PHONE_DISPLAY}.`,
  keywords: [
    "Wisata Tour Merapi",
    "Wisata Merapi",
    "Lava Tour Merapi",
    "Tour Merapi Jogja",
    "Jeep Merapi",
    "Sewa Jeep Merapi",
    "Paket Lava Tour Merapi",
    "Jeep Kaliurang Merapi",
    "Harga Jeep Merapi",
  ],
  icons: {
    icon: SITE_ASSETS.logo,
    apple: SITE_ASSETS.logo,
  },
  metadataBase: new URL(SITE_URL),
  alternates: {
    canonical: "/",
  },
  openGraph: {
    title: "Wisata Tour Merapi – Lava Tour Jeep Jogja | Wisata Merapi",
    description:
      "Nikmati serunya berpetualang di sepanjang bekas aliran lahar dingin erupsi Merapi 2010 menggunakan mobil Jeep 4x4. Paket mulai Rp 450.000 per Jeep.",
    type: "website",
    url: `${SITE_URL}/`,
    images: [
      {
        url: SITE_ASSETS.ogImage,
        width: 1200,
        height: 630,
        alt: "Wisata Tour Merapi dengan Jeep Lava Tour",
      },
    ],
    locale: "id_ID",
  },
  twitter: {
    card: "summary_large_image",
    title: "Wisata Tour Merapi – Lava Tour Jeep Jogja | Wisata Merapi",
    description:
      "Jelajahi Bunker Kaliadem, Petilasan Mbah Maridjan, Batu Alien, & Kali Kuning dengan Jeep 4x4.",
    images: [SITE_ASSETS.ogImage],
  },
  robots: {
    index: true,
    follow: true,
    googleBot: {
      index: true,
      follow: true,
    },
  },
  ...(googleVerification ? { verification: { google: googleVerification } } : {}),
};

// Structured data hanya memuat fakta yang bersumber dari konten situs (paket, harga, jam, kontak).
// Alamat jalan & koordinat sengaja tidak dicantumkan sampai data resmi basecamp tersedia.
const jsonLd = {
  "@context": "https://schema.org",
  "@graph": [
    {
      "@type": "WebSite",
      "@id": `${SITE_URL}/#website`,
      url: SITE_URL,
      name: "Wisata Merapi",
      inLanguage: "id-ID",
    },
    {
      "@type": "TravelAgency",
      "@id": `${SITE_URL}/#business`,
      name: "Wisata Merapi – Lava Tour Jeep Merapi",
      alternateName: "Wisata Tour Merapi",
      description:
        "Layanan wisata edukasi dan adventure berkeliling kawasan Gunung Merapi yang terkena dampak erupsi 2010 menggunakan mobil Jeep kapasitas 4 penumpang.",
      url: SITE_URL,
      telephone: `+${CONTACT.WA_NUMBER}`,
      priceRange: "Rp 450.000 - Rp 750.000",
      image: `${SITE_URL}${SITE_ASSETS.ogImage}`,
      logo: `${SITE_URL}${SITE_ASSETS.logo}`,
      areaServed: "Kaliurang, Sleman, Daerah Istimewa Yogyakarta",
      openingHoursSpecification: [
        {
          "@type": "OpeningHoursSpecification",
          dayOfWeek: [
            "Monday",
            "Tuesday",
            "Wednesday",
            "Thursday",
            "Friday",
            "Saturday",
            "Sunday",
          ],
          opens: "04:30",
          closes: "16:30",
        },
      ],
      sameAs: [CONTACT.TIKTOK_URL, CONTACT.INSTAGRAM_URL],
      hasOfferCatalog: {
        "@type": "OfferCatalog",
        name: "Paket Jeep Lava Tour Merapi",
        itemListElement: JEEP_PACKAGES.map((pkg) => ({
          "@type": "Offer",
          name: pkg.name,
          price: pkg.price,
          priceCurrency: "IDR",
          description: `Harga per Jeep (maks. 4 penumpang). ${pkg.duration}. ${pkg.routes.join(", ")}.`,
          itemOffered: {
            "@type": "TouristTrip",
            name: `${pkg.name} Lava Tour Merapi`,
          },
        })),
      },
    },
    {
      "@type": "FAQPage",
      "@id": `${SITE_URL}/#faq`,
      mainEntity: [
        {
          "@type": "Question",
          name: "Ini nanti dijemput atau ada titik kumpulnya ya min?",
          acceptedAnswer: {
            "@type": "Answer",
            text: "Kalau menginap di area Kaliurang (terjangkau) bisa langsung jemput pakai Jeep. Jika di luar itu nanti bisa pakai jasa antar jemput atau bertemu langsung di basecamp kami.",
          },
        },
        {
          "@type": "Question",
          name: "Apakah harga sudah termasuk dokumentasi?",
          acceptedAnswer: {
            "@type": "Answer",
            text: "Belum, tapi jika sekadar dokumentasi pakai HP pribadi nanti bisa dibantu driver. Jika butuh foto & drone, tulis di kolom Tambahan saat mengisi Form Booking.",
          },
        },
        {
          "@type": "Question",
          name: "Apakah anak satu tahun boleh ikut min?",
          acceptedAnswer: {
            "@type": "Answer",
            text: "Boleh. Satu Jeep maksimal 4 penumpang (+1 balita masih bisa).",
          },
        },
        {
          "@type": "Question",
          name: "Apakah di basecamp tersedia toilet & tempat ibadah?",
          acceptedAnswer: {
            "@type": "Answer",
            text: "Ya, tersedia.",
          },
        },
        {
          "@type": "Question",
          name: "Free jas hujan ngga min?",
          acceptedAnswer: {
            "@type": "Answer",
            text: "Untuk jas hujan beli sendiri ya, nanti di lokasi banyak yang jual.",
          },
        },
      ],
    },
  ],
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html
      lang="id"
      className={`scroll-smooth ${manrope.variable} ${montserrat.variable}`}
    >
      <head>
        <script
          type="application/ld+json"
          dangerouslySetInnerHTML={{ __html: JSON.stringify(jsonLd) }}
        />
      </head>
      <body className="bg-white text-gray-900 font-sans">{children}</body>
    </html>
  );
}
