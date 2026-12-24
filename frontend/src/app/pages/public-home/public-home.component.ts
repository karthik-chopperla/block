import { Component, OnInit, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { Router, RouterLink } from '@angular/router';
import { AuthService } from '../../services/auth.service';
import { PropertyService, PropertySummary } from '../../services/property.service';

@Component({
  selector: 'app-public-home',
  standalone: true,
  imports: [FormsModule, RouterLink],
  templateUrl: './public-home.component.html',
  styleUrl: './public-home.component.scss',
})
export class PublicHomeComponent implements OnInit {
  private router = inject(Router);
  protected auth = inject(AuthService);
  private propertyService = inject(PropertyService);

  query = '';
  error = signal<string | null>(null);
  properties = signal<PropertySummary[]>([]);
  propertiesLoading = signal(true);
  propertiesError = signal<string | null>(null);

  async ngOnInit(): Promise<void> {
    await this.loadProperties();
  }

  async loadProperties(): Promise<void> {
    this.propertiesLoading.set(true);
    this.propertiesError.set(null);
    try {
      const result = await this.propertyService.listProperties();
      this.properties.set(result.properties);
    } catch (error: unknown) {
      this.propertiesError.set(error instanceof Error ? error.message : 'Property list unavailable.');
    } finally {
      this.propertiesLoading.set(false);
    }
  }

  async search() {
    const id = this.query.trim();
    if (!id) {
      this.error.set('Enter a property ID to search.');
      return;
    }
    this.error.set(null);
    try {
      await this.propertyService.getProperty(id);
      await this.router.navigate(['/property', id]);
    } catch (error: unknown) {
      this.error.set(error instanceof Error ? error.message : 'Property lookup failed.');
    }
  }
}
